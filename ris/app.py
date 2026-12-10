"""RIS minimal du projet SIH-ITS : gere le cycle de vie d'une demande d'imagerie.

Etats : demandee -> planifiee -> realisee -> interpretee -> validee
        (annulee possible depuis demandee ou planifiee uniquement)
Les donnees sont stockees dans le serveur FHIR (HAPI) ; les images sont dans Orthanc.
"""
import os
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from xml.sax.saxutils import escape

import requests
from flask import Flask, jsonify, request

FHIR = os.environ.get("FHIR_URL", "http://hapi-fhir:8080/fhir").rstrip("/")
ORTHANC = os.environ.get("ORTHANC_URL", "http://orthanc:8042").rstrip("/")
ORTHANC_AUTH = (os.environ.get("ORTHANC_USER", "orthanc"), os.environ.get("ORTHANC_PASSWORD", ""))
DEFAULT_RADIOLOGIST = os.environ.get("DEFAULT_RADIOLOGIST", "prac-002")
OID_ROOT = "2.25.100200300400500600700800900"  # racine locale de demonstration
TIMEOUT = 10
JSON = {"Content-Type": "application/fhir+json", "Accept": "application/fhir+json"}

DEMANDEE, PLANIFIEE, REALISEE = "demandee", "planifiee", "realisee"
INTERPRETEE, VALIDEE, ANNULEE = "interpretee", "validee", "annulee"

# action -> (etats de depart autorises, etat d'arrivee)
TRANSITIONS = {
    "schedule": ({DEMANDEE}, PLANIFIEE),
    "perform": ({PLANIFIEE}, REALISEE),
    "report": ({REALISEE}, INTERPRETEE),
    "validate": ({INTERPRETEE}, VALIDEE),
    "cancel": ({DEMANDEE, PLANIFIEE}, ANNULEE),
}

app = Flask(__name__)


class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


@app.errorhandler(ApiError)
def handle_api_error(e):
    return jsonify({"erreur": e.message}), e.status


# ---------- acces FHIR / Orthanc ----------
def fhir_get(path, params=None):
    try:
        r = requests.get(f"{FHIR}/{path}", params=params, headers={"Accept": "application/fhir+json"}, timeout=TIMEOUT)
    except requests.RequestException:
        raise ApiError(503, "Serveur FHIR indisponible")
    if r.status_code in (404, 410):
        raise ApiError(404, f"Ressource introuvable : {path}")
    if r.status_code >= 400:
        raise ApiError(502, f"Erreur FHIR {r.status_code} sur {path}")
    return r.json()


def fhir_put(resource):
    path = f"{resource['resourceType']}/{resource['id']}"
    try:
        r = requests.put(f"{FHIR}/{path}", json=resource, headers=JSON, timeout=TIMEOUT)
    except requests.RequestException:
        raise ApiError(503, "Serveur FHIR indisponible")
    if r.status_code >= 400:
        raise ApiError(502, f"Ecriture refusee par FHIR ({r.status_code}) sur {path}")


def fhir_put_xml(binary_id, xml_bytes):
    try:
        r = requests.put(f"{FHIR}/Binary/{binary_id}", data=xml_bytes,
                         headers={"Content-Type": "application/xml"}, timeout=TIMEOUT)
    except requests.RequestException:
        raise ApiError(503, "Serveur FHIR indisponible")
    if r.status_code >= 400:
        raise ApiError(502, f"Ecriture du CDA refusee ({r.status_code})")


def fhir_get_optional(path):
    try:
        return fhir_get(path)
    except ApiError as e:
        if e.status == 404:
            return None
        raise


def fhir_search(rtype, params):
    bundle = fhir_get(rtype, params)
    # on ignore les entrees parasites (ex. OperationOutcome ajoute par le serveur)
    return [e["resource"] for e in bundle.get("entry", [])
            if e.get("resource", {}).get("resourceType") == rtype]


def orthanc_find(accession):
    try:
        r = requests.post(f"{ORTHANC}/tools/find",
                          json={"Level": "Study", "Query": {"AccessionNumber": accession}, "Expand": True},
                          auth=ORTHANC_AUTH, timeout=TIMEOUT)
    except requests.RequestException:
        raise ApiError(503, "PACS indisponible : la demande reste dans son etat actuel, reessayez plus tard")
    if r.status_code >= 400:
        raise ApiError(502, f"Erreur PACS {r.status_code}")
    return r.json()


# ---------- logique metier ----------
def suffix(sr_id):
    return sr_id.split("-", 1)[1] if "-" in sr_id else sr_id


def ref_id(reference):
    return reference.split("/")[-1]


def related(sr):
    # regle d'identifiants : rdv-XXX et cr-XXX partagent le suffixe de la prescription sr-XXX
    sfx = suffix(sr["id"])
    return fhir_get_optional(f"Appointment/rdv-{sfx}"), fhir_get_optional(f"DiagnosticReport/cr-{sfx}")


def compute_state(sr, app_res, report):
    if sr.get("status") == "revoked":
        return ANNULEE
    if report:
        return VALIDEE if report.get("status") == "final" else INTERPRETEE
    if app_res:
        if app_res.get("status") == "fulfilled":
            return REALISEE
        if app_res.get("status") == "booked":
            return PLANIFIEE
    return DEMANDEE


def load(sr_id):
    sr = fhir_get(f"ServiceRequest/{sr_id}")
    app_res, report = related(sr)
    return sr, app_res, report, compute_state(sr, app_res, report)


def check_transition(action, state):
    allowed_from, _ = TRANSITIONS[action]
    if state not in allowed_from:
        raise ApiError(409, f"Transition refusee : '{action}' impossible depuis l'etat '{state}' "
                            f"(etats autorises : {', '.join(sorted(allowed_from))})")


def now_iso():
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def practitioner_in(app_res):
    for p in app_res.get("participant", []):
        ref = p.get("actor", {}).get("reference", "")
        if ref.startswith("Practitioner/"):
            return ref
    raise ApiError(409, "Aucun radiologue associe au rendez-vous")


def do_schedule(sr, body):
    rid = body.get("radiologist", DEFAULT_RADIOLOGIST)
    fhir_get(f"Practitioner/{rid}")  # leve 404 si inconnu
    start = body.get("start")
    if not start:
        start_dt = (datetime.now(timezone.utc) + timedelta(days=1)).replace(hour=8, minute=0, second=0, microsecond=0)
        start = start_dt.isoformat()
    end = body.get("end")
    if not end:
        end = (datetime.fromisoformat(start.replace("Z", "+00:00")) + timedelta(minutes=20)).isoformat()
    fhir_put({
        "resourceType": "Appointment", "id": f"rdv-{suffix(sr['id'])}", "status": "booked",
        "basedOn": [{"reference": f"ServiceRequest/{sr['id']}"}],
        "description": sr.get("code", {}).get("text", "Examen d'imagerie"),
        "start": start, "end": end,
        "participant": [
            {"actor": sr["subject"], "status": "accepted"},
            {"actor": {"reference": f"Practitioner/{rid}"}, "status": "accepted"},
        ],
    })


def do_perform(sr, app_res):
    accession = (sr.get("identifier") or [{"value": sr["id"]}])[0]["value"]
    studies = orthanc_find(accession)
    if not studies:
        raise ApiError(409, f"Aucune etude dans le PACS pour le numero d'acces '{accession}'")
    study = studies[0]
    pacs_patient = study.get("PatientMainDicomTags", {}).get("PatientID")
    expected = ref_id(sr["subject"]["reference"])
    if pacs_patient != expected:
        raise ApiError(409, f"Incoherence patient : la demande concerne '{expected}' mais l'etude du PACS "
                            f"concerne '{pacs_patient}'. Aucun rattachement effectue.")
    tags = study.get("MainDicomTags", {})
    uid = tags.get("StudyInstanceUID", "")
    img = {
        "resourceType": "ImagingStudy", "id": f"img-{suffix(sr['id'])}",
        "identifier": [
            {"system": "urn:dicom:uid", "value": f"urn:oid:{uid}"},
            {"type": {"coding": [{"system": "http://terminology.hl7.org/CodeSystem/v2-0203", "code": "ACSN"}]},
             "system": "urn:sih-its:accession", "value": accession},
            {"system": "urn:orthanc:study", "value": study.get("ID", "")},
        ],
        "status": "available", "subject": sr["subject"],
        "basedOn": [{"reference": f"ServiceRequest/{sr['id']}"}],
        "numberOfSeries": len(study.get("Series", [])),
    }
    if sr.get("encounter"):
        img["encounter"] = sr["encounter"]
    d = tags.get("StudyDate", "")
    if len(d) == 8:
        img["started"] = f"{d[:4]}-{d[4:6]}-{d[6:]}"
    if tags.get("StudyDescription"):
        img["description"] = tags["StudyDescription"]
    fhir_put(img)
    app_res["status"] = "fulfilled"
    fhir_put(app_res)


def do_report(sr, app_res, body):
    conclusion = (body.get("conclusion") or "").strip()
    if not conclusion:
        raise ApiError(400, "Le champ 'conclusion' est obligatoire")
    radiologist = practitioner_in(app_res)
    dr = {
        "resourceType": "DiagnosticReport", "id": f"cr-{suffix(sr['id'])}",
        "identifier": [{"system": "urn:sih-its:diagnosticreport", "value": f"cr-{suffix(sr['id'])}"}],
        "basedOn": [{"reference": f"ServiceRequest/{sr['id']}"}],
        "status": "preliminary",
        "category": [{"coding": [{"system": "http://terminology.hl7.org/CodeSystem/v2-0074", "code": "RAD",
                                   "display": "Radiology"}]}],
        "code": sr.get("code", {"text": "Examen d'imagerie"}),
        "subject": sr["subject"],
        "effectiveDateTime": now_iso()[:10], "issued": now_iso(),
        "performer": [{"reference": radiologist}], "resultsInterpreter": [{"reference": radiologist}],
        "imagingStudy": [{"reference": f"ImagingStudy/img-{suffix(sr['id'])}"}],
        "conclusion": conclusion,
    }
    if sr.get("encounter"):
        dr["encounter"] = sr["encounter"]
    fhir_put(dr)


def cda_time(iso):
    dt = datetime.fromisoformat(iso.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.strftime("%Y%m%d%H%M%S%z")


def person_name(res):
    n = (res.get("name") or [{}])[0]
    return (n.get("prefix", [""])[0] if n.get("prefix") else ""), (n.get("given", [""])[0] if n.get("given") else ""), n.get("family", "")


def build_cda(sr, dr, patient, practitioner, encounter):
    sfx = suffix(sr["id"])
    t = cda_time(dr["issued"])
    pgiven, pfam = person_name(patient)[1], person_name(patient)[2]
    prefix, agiven, afam = person_name(practitioner)
    gender = {"male": "M", "female": "F"}.get(patient.get("gender"), "UN")
    birth = patient.get("birthDate", "").replace("-", "")
    indication = ""
    if encounter and encounter.get("reasonCode"):
        indication = encounter["reasonCode"][0].get("text", "")
    exam = dr.get("code", {}).get("text", "")
    paragraphs = [f"Examen : {exam}"]
    if indication:
        paragraphs.append(f"Indication : {indication}")
    paragraphs.append(f"Conclusion : {dr.get('conclusion', '')}")
    paragraphs.append(f"References : prescription {sr['id']}, compte rendu {dr['id']}.")
    body = "\n            ".join(f"<paragraph>{escape(p)}</paragraph>" for p in paragraphs)
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<ClinicalDocument xmlns="urn:hl7-org:v3">
  <realmCode code="FR"/>
  <typeId root="2.16.840.1.113883.1.3" extension="POCD_HD000040"/>
  <id root="{OID_ROOT}" extension="cda-{sfx}"/>
  <code code="18748-4" codeSystem="2.16.840.1.113883.6.1" displayName="Diagnostic imaging study"/>
  <title>Compte rendu de radiologie</title>
  <effectiveTime value="{t}"/>
  <confidentialityCode code="N" codeSystem="2.16.840.1.113883.5.25"/>
  <languageCode code="fr-FR"/>
  <recordTarget>
    <patientRole>
      <id root="{OID_ROOT}" extension="{escape(patient['id'])}"/>
      <patient>
        <name><given>{escape(pgiven)}</given><family>{escape(pfam)}</family></name>
        <administrativeGenderCode code="{gender}" codeSystem="2.16.840.1.113883.5.1"/>
        <birthTime value="{birth}"/>
      </patient>
    </patientRole>
  </recordTarget>
  <author>
    <time value="{t}"/>
    <assignedAuthor>
      <id root="{OID_ROOT}" extension="{escape(practitioner['id'])}"/>
      <assignedPerson>
        <name><prefix>{escape(prefix)}</prefix><given>{escape(agiven)}</given><family>{escape(afam)}</family></name>
      </assignedPerson>
    </assignedAuthor>
  </author>
  <custodian>
    <assignedCustodian>
      <representedCustodianOrganization>
        <id root="{OID_ROOT}" extension="hopital-fictif"/>
        <name>Hopital fictif SIH-ITS</name>
      </representedCustodianOrganization>
    </assignedCustodian>
  </custodian>
  <inFulfillmentOf>
    <order><id root="{OID_ROOT}" extension="{escape(sr['id'])}"/></order>
  </inFulfillmentOf>
  <component>
    <structuredBody>
      <component>
        <section>
          <title>Compte rendu</title>
          <text>
            {body}
          </text>
        </section>
      </component>
    </structuredBody>
  </component>
</ClinicalDocument>
"""


def do_validate(sr, dr):
    sfx = suffix(sr["id"])
    patient = fhir_get("Patient/" + ref_id(sr["subject"]["reference"]))
    radiologist_ref = dr["resultsInterpreter"][0]["reference"]
    practitioner = fhir_get(radiologist_ref)
    encounter = fhir_get(sr["encounter"]["reference"]) if sr.get("encounter") else None
    dr["status"] = "final"
    dr["issued"] = now_iso()
    cda = build_cda(sr, dr, patient, practitioner, encounter)
    ET.fromstring(cda.encode("utf-8"))  # le XML doit etre bien forme avant d'etre stocke
    fhir_put(dr)
    fhir_put_xml(f"cda-{sfx}", cda.encode("utf-8"))
    docref = {
        "resourceType": "DocumentReference", "id": f"doc-{sfx}",
        "identifier": [{"system": "urn:sih-its:documentreference", "value": f"doc-{sfx}"}],
        "status": "current", "docStatus": "final",
        "type": {"coding": [{"system": "http://loinc.org", "code": "18748-4", "display": "Diagnostic imaging study"}]},
        "subject": sr["subject"], "date": dr["issued"],
        "author": [{"reference": radiologist_ref}],
        "description": "Compte rendu CDA de l'examen d'imagerie",
        "content": [{"attachment": {"contentType": "application/xml", "url": f"Binary/cda-{sfx}",
                                    "title": f"CDA compte rendu {dr['id']}"}}],
        "context": {"related": [{"reference": f"ServiceRequest/{sr['id']}"},
                                 {"reference": f"DiagnosticReport/{dr['id']}"}]},
    }
    if sr.get("encounter"):
        docref["context"]["encounter"] = [sr["encounter"]]
    fhir_put(docref)


def do_cancel(sr, app_res):
    if app_res and app_res.get("status") == "booked":
        app_res["status"] = "cancelled"
        fhir_put(app_res)
    sr["status"] = "revoked"
    fhir_put(sr)


def summary(sr, state):
    return {"id": sr["id"], "patient": sr.get("subject", {}).get("reference"),
            "examen": sr.get("code", {}).get("text"), "etat": state,
            "actions_possibles": [a for a, (src, _) in TRANSITIONS.items() if state in src]}


# ---------- routes ----------
@app.get("/health")
def health():
    return jsonify({"statut": "ok"})


@app.get("/requests")
def list_requests():
    out = []
    for sr in fhir_search("ServiceRequest", {"_count": "100"}):
        app_res, report = related(sr)
        out.append(summary(sr, compute_state(sr, app_res, report)))
    return jsonify(out)


@app.get("/requests/<sr_id>")
def get_request(sr_id):
    sr, _, _, state = load(sr_id)
    return jsonify(summary(sr, state))


@app.post("/requests/<sr_id>/<action>")
def act(sr_id, action):
    if action not in TRANSITIONS:
        raise ApiError(404, f"Action inconnue : {action}")
    body = request.get_json(silent=True) or {}
    sr, app_res, report, state = load(sr_id)
    check_transition(action, state)
    if action == "schedule":
        do_schedule(sr, body)
    elif action == "perform":
        do_perform(sr, app_res)
    elif action == "report":
        do_report(sr, app_res, body)
    elif action == "validate":
        do_validate(sr, report)
    elif action == "cancel":
        do_cancel(sr, app_res)
    sr, _, _, new_state = load(sr_id)
    return jsonify({"message": f"{action} effectue", "ancien_etat": state, **summary(sr, new_state)})


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=5000)
