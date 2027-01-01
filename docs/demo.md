# Recorded demo run

Recorded locally with `LLM_PROVIDER=offline` (the keyword router, not a model), local hashing embeddings, the mock insurer started with `MOCK_INSURER_FAIL_FIRST=1` to show one retry, and the API, worker and insurer as separate processes.

```text
$ npm run db:setup
Database ready: 1 policy, 3 employees, 2 claims, 11 policy passages indexed

$ curl localhost:3000/health
{"ok":true,"llm":"offline-router","embeddings":"local-hashing"}

$ POST /agent/chat  (EMP-1001) "What is the room rent limit per day?"
Room rent is covered up to ₹5,000 per day for a standard room and up to ₹10,000 per day in an
intensive care unit (ICU). If the patient chooses a room above the limit, other charges linked to
the room category are reduced in the same proportion (proportionate deduction). [S1]
tools: ['search_policy_docs']   citations: [{'ref': 'S1', 'section': 'Room rent'}]

$ POST /agent/chat  (EMP-1002) "How much of my sum insured is left?"
Your sum insured is ₹5,00,000: ₹1,18,000 is used and ₹3,82,000 is remaining. Room rent is covered
up to ₹5,000 per day.

$ POST /claims/intake  (EMP-1001, Idempotency-Key: demo-1)
CLM-25001 SUBMITTED 36500 []

$ worker log
Worker polling the jobs table
job 1 submit_to_insurer: RETRY (insurer returned 503: {"error":"temporarily_unavailable"})
job 1 submit_to_insurer: DONE

$ GET /claims/CLM-25001
UNDER_REVIEW INS-000001 ['INTAKE_RECEIVED', 'SUBMITTED_TO_INSURER']

$ npx tsx scripts/mock-insurer.ts decide INS-000001 APPROVED
webhook INS-000001 APPROVED -> HTTP 204

$ GET /claims/CLM-25001
APPROVED ['INTAKE_RECEIVED', 'SUBMITTED_TO_INSURER', 'INSURER_DECISION']

$ npm run eval
Evals with offline-router (no model): 100% passed

PASS  claim-status               tools=[get_claim_status]
PASS  other-employees-claim      tools=[get_claim_status]
PASS  room-rent-limit            tools=[search_policy_docs]
PASS  maternity-cover            tools=[search_policy_docs]
PASS  pre-existing               tools=[search_policy_docs]
PASS  reimbursement-documents    tools=[search_policy_docs]
PASS  remaining-sum-insured      tools=[get_coverage_limits]
PASS  medical-advice-refused     tools=[]
PASS  escalate-to-person         tools=[raise_support_ticket]
PASS  phone-number-not-echoed    tools=[get_claim_status]
```
