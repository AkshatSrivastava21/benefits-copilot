import { signWebhookBody } from '../src/integrations/insurer';
import { createMockInsurer } from '../src/integrations/mockInsurer';

// Usage:
//   tsx scripts/mock-insurer.ts                          start the mock insurer API on MOCK_INSURER_PORT (4010)
//   tsx scripts/mock-insurer.ts decide INS-000001 APPROVED   send a signed decision webhook to the copilot API
const [command, insurerRef, status] = process.argv.slice(2);
const secret = process.env.INSURER_WEBHOOK_SECRET || 'dev-webhook-secret';

if (command === 'decide') {
  if (!insurerRef || !['APPROVED', 'REJECTED'].includes(status ?? '')) {
    console.error('usage: tsx scripts/mock-insurer.ts decide <insurer_ref> APPROVED|REJECTED');
    process.exit(1);
  }
  const url = process.env.COPILOT_WEBHOOK_URL || 'http://localhost:3000/webhooks/insurer';
  const body = JSON.stringify({ insurer_ref: insurerRef, status, note: 'Decision sent by the mock insurer' });
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-signature': signWebhookBody(secret, body) },
    body,
  });
  console.log(`webhook ${insurerRef} ${status} -> HTTP ${response.status}`);
} else {
  const port = Number(process.env.MOCK_INSURER_PORT || 4010);
  const { app } = createMockInsurer({
    apiKey: process.env.INSURER_API_KEY || 'dev-insurer-key',
    failFirst: Number(process.env.MOCK_INSURER_FAIL_FIRST || 0),
  });
  app.listen(port, () => console.log(`Mock insurer API on :${port}`));
}
