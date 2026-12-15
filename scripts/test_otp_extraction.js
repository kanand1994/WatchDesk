'use strict';

const { extractOtpFromEmailText } = require('../src/emailMonitor');

const testCases = [
  {
    name: 'Standard new format with spaces (from user screenshot)',
    text: `Sign in to Assertion® SecureVoice™
Use the verification code below to complete your sign-in.

z w 0 8 d i

Tip: Triple-click (or tap and hold) the code above to select it, then copy and paste it in.
If you didn't request this code, you can safely ignore this email — no one can access your account without it.
Sincerely,
Secure Voice Support
assertion.cloud`,
    expected: 'zw08di',
  },
  {
    name: 'New format collapsed into single line',
    text: `Sign in to Assertion® SecureVoice™ Use the verification code below to complete your sign-in. z w 0 8 d i Tip: Triple-click (or tap and hold) the code above to select it, then copy and paste it in. If you didn't request this code, you can safely ignore this email — no one can access your account without it. Sincerely, Secure Voice Support assertion.cloud`,
    expected: 'zw08di',
  },
  {
    name: 'New format with non-breaking spaces (&nbsp;)',
    text: `Sign in to Assertion® SecureVoice™\nUse the verification code below to complete your sign-in.\n\nz\u00A0w\u00A00\u00A08\u00A0d\u00A0i\n\nTip: Triple-click (or tap and hold) the code above to select it`,
    expected: 'zw08di',
  },
  {
    name: 'New format with all numeric digits',
    text: `Sign in to Assertion® SecureVoice™\nUse the verification code below to complete your sign-in.\n\n8 3 0 1 9 5\n\nTip: Triple-click (or tap and hold) the code above to select it`,
    expected: '830195',
  },
  {
    name: 'New format with uppercase letters',
    text: `Sign in to Assertion® SecureVoice™\nUse the verification code below to complete your sign-in.\n\nK 9 X 2 M L\n\nTip: Triple-click (or tap and hold) the code above to select it`,
    expected: 'K9X2ML',
  },
  {
    name: 'New format without spaces (e.g. css letter spacing only)',
    text: `Sign in to Assertion® SecureVoice™\nUse the verification code below to complete your sign-in.\n\nzw08di\n\nTip: Triple-click (or tap and hold) the code above to select it`,
    expected: 'zw08di',
  },
  {
    name: 'New format with extra whitespace/tabs',
    text: `Sign in to Assertion® SecureVoice™\nUse the verification code below to complete your sign-in.\n\t\tz   w   0   8   d   i\t\nTip: Triple-click`,
    expected: 'zw08di',
  },
  {
    name: 'Legacy email format with quotes',
    text: `Your verification code to login to Assertion® SecureVoice™ is '4a9b2c'.`,
    expected: '4a9b2c',
  },
  {
    name: 'Legacy format without quotes',
    text: `Your verification code to login to Assertion® SecureVoice™ is 7F8e1A.`,
    expected: '7F8e1A',
  },
  {
    name: 'Negative test: generic non-OTP text should return null',
    text: `Hello team, please find the attached weekly report for review. assertion.cloud status is normal.`,
    expected: null,
  },
  {
    name: 'Negative test: words like "Secure" or "ignore" in body without code',
    text: `Sign in to Assertion® SecureVoice™. If you didn't request this, ignore this email. Secure access support.`,
    expected: null,
  },
];

let allPassed = true;
for (const tc of testCases) {
  const result = extractOtpFromEmailText(tc.text);
  const passed = result === tc.expected;
  console.log(`${passed ? '✅' : '❌'} [${tc.name}]: expected "${tc.expected}", got "${result}"`);
  if (!passed) allPassed = false;
}

if (!allPassed) {
  console.error('\nSome tests failed!');
  process.exit(1);
} else {
  console.log('\nAll test cases passed successfully!');
}
