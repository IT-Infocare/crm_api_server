const test = require('node:test');
const assert = require('node:assert');
const { validateLeadSchedule } = require('../src/utils/validators');
const { sanitizeFileName, validateFileMeta } = require('../src/routes/attachments');

test('lead schedule validation', () => {
  assert.ok(validateLeadSchedule({ next_follow_up_at: 'nope' }).error);
  assert.ok(validateLeadSchedule({ next_follow_up_type: 'email' }).error);
  const ok = validateLeadSchedule({ next_follow_up_at: '2026-12-10T09:00:00Z', next_follow_up_type: 'Call', created_at: '2026-12-01' });
  assert.strictEqual(ok.values.next_follow_up_type, 'call');
  assert.strictEqual(validateLeadSchedule({ next_follow_up_at: null }).values.next_follow_up_at, null);
});

test('file name sanitising', () => {
  assert.strictEqual(sanitizeFileName('../../etc/pass wd.pdf'), 'pass_wd.pdf');
  assert.strictEqual(sanitizeFileName('.hidden<script>.png'), 'hidden_script_.png');
});

test('file meta validation', () => {
  const base = { file_name: 'a.pdf', file_type: 'application/pdf', file_size: 100 };
  assert.ok(!validateFileMeta(base).error);
  assert.ok(validateFileMeta({ ...base, file_name: 'a.exe' }).error);
  assert.ok(validateFileMeta({ ...base, file_type: 'image/png' }).error);
  assert.ok(validateFileMeta({ ...base, file_size: 11 * 1024 * 1024 }).error);
});
