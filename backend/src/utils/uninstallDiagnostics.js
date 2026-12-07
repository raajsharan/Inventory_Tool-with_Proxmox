'use strict';
// ManageEngine's Linux uninstaller (RemoveUEMSAgent.sh) asks for a TOTP - a time-based code from
// the Endpoint Central console - and answers "Invalid TOTP provided. Ensure that the machine's
// time and time zone are correctly synchronized with the server" when it does not match. These
// helpers measure the target's clock on the same SSH connection that runs the uninstall (so the
// code is not kept waiting) and turn a rejection into something an admin can act on.

const CLOCK_MARK = 'UEMS_CLOCK::';
const NTP_MARK   = 'UEMS_NTP::';

// A TOTP is only accepted within about one 30 s step of the issuing clock.
const SKEW_TOLERANCE_SEC = 20;

// Two plain commands, no $(...) or backticks, so it parses in any login shell. `date +%s` is the
// epoch (timezone-independent); %z/%Z are the zone the machine believes it is in. The NTP flag is
// best-effort: silent when timedatectl is missing.
function buildClockProbe() {
  return `date +'${CLOCK_MARK}%s::%z::%Z'; `
    + `timedatectl show -p NTPSynchronized --value 2>/dev/null | sed 's/^/${NTP_MARK}/'`;
}

// Removes the probe lines from the command output and returns what they said.
function splitClockProbe(output) {
  const lines = String(output || '').split(/\r?\n/);
  const kept = [];
  let clock = null;
  let ntp = null;
  for (const line of lines) {
    if (line.startsWith(CLOCK_MARK)) {
      const [epoch, offset, zone] = line.slice(CLOCK_MARK.length).split('::');
      const n = Number(epoch);
      if (Number.isFinite(n) && n > 0) clock = { epochSec: n, offset: offset || '', zone: (zone || '').trim() };
    } else if (line.startsWith(NTP_MARK)) {
      ntp = line.slice(NTP_MARK.length).trim().toLowerCase();
    } else {
      kept.push(line);
    }
  }
  if (clock && ntp) clock.ntpSynchronized = ntp === 'yes';
  return { output: kept.join('\n'), clock };
}

// The installer draws a progress line with cursor/colour escapes; shown raw they become the
// "[2K[A" and "[1;31m" boxes in the output panel.
function stripAnsi(text) {
  // eslint-disable-next-line no-control-regex
  return String(text || '').replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\r(?!\n)/g, '\n');
}

function isTotpRejection(output) {
  return /invalid\s+t?otp/i.test(String(output || ''));
}

function humanSkew(sec) {
  const a = Math.abs(sec);
  if (a < 90) return `${Math.round(a)} seconds`;
  if (a < 5400) return `${Math.round(a / 60)} minutes`;
  return `${(a / 3600).toFixed(1)} hours`;
}

/**
 * Explanation appended to the output after a TOTP rejection.
 * @param {{ epochSec:number, offset:string, zone:string, ntpSynchronized?:boolean }|null} clock
 * @param {number} serverNowMs this server's time when the command was sent
 */
function totpHint(clock, serverNowMs) {
  const head = '\n--- Why the TOTP was rejected ---\n';
  if (!clock) {
    return head
      + 'Could not read this machine\'s clock, so the offset is unknown. A TOTP changes every ~30 seconds: '
      + 'fetch a fresh one (Endpoint Central > Agent > Computers > View OTP, for THIS computer) and submit it straight away.';
  }

  const skewSec = clock.epochSec - Math.round(serverNowMs / 1000);
  const where = `${clock.zone || 'unknown zone'} ${clock.offset || ''}`.trim();
  const ntp = clock.ntpSynchronized === false ? ' NTP sync is OFF on this machine.' : '';

  if (Math.abs(skewSec) > SKEW_TOLERANCE_SEC) {
    const dir = skewSec > 0 ? 'ahead of' : 'behind';
    return head
      + `This machine's clock is ${humanSkew(skewSec)} ${dir} the Inventory server (it reports ${where}).${ntp}\n`
      + 'The code is checked against the clock it was issued on, so it can never match until the clocks agree. '
      + 'A whole-hour difference means the time zone is wrong. On the machine:\n'
      + '  sudo timedatectl set-timezone <Region/City>\n'
      + '  sudo timedatectl set-ntp true      (or: sudo chronyc makestep)\n'
      + 'then fetch a NEW TOTP and run Reinstall again.';
  }

  return head
    + `This machine's clock agrees with the Inventory server (offset ${Math.round(skewSec)} s, ${where}).${ntp}\n`
    + 'So the clock is not the cause. Most likely the code expired (it changes every ~30 seconds) or was issued '
    + 'for a different computer. In Endpoint Central open View OTP for exactly this computer, then enter the '
    + 'code and submit within a few seconds.';
}

// The OTP is placed inside a shell command that runs on the target, so only characters that a
// code can contain are let through. Whitespace is dropped ("123 456" as some consoles show it).
function normalizeOtp(otp) {
  const clean = String(otp == null ? '' : otp).replace(/\s+/g, '');
  return /^[A-Za-z0-9_-]{1,64}$/.test(clean) ? clean : null;
}

module.exports = {
  buildClockProbe, splitClockProbe, stripAnsi, isTotpRejection, totpHint, normalizeOtp,
  SKEW_TOLERANCE_SEC,
};
