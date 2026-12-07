/**
 * linuxInstallCmd.js
 * ------------------
 * Helpers for the Linux ManageEngine agent install command.
 *
 * Newer UEMS_LinuxAgent.bin builds refuse to run in a session without a terminal:
 *   "UEMS Agent Installation Failed! - Non-interactive session detected. Use "-c" to
 *    skip the Device Control Consent prompt for automated installations."
 * An SSH exec has no terminal, so piping "y" into it does not help — the installer needs
 * the -c flag. The install is only ever started by an admin from Software Status, so that
 * admin's approval stands in for the prompt.
 */
const path = require('path');

const DEFAULT_LINUX_INSTALL_CMD = 'chmod +x {installer} && sudo {installer} --silent';

/**
 * Add -c right after the installer in an install command, unless it is already there.
 *
 * The command is split into simple commands (on && || ; |) and the first one that runs
 * the installer gets the flag — so `chmod +x X && ./X`, `sudo {installer} --silent` and
 * `... && sudo X && rm -f X` all work, while `chmod`/`rm` that merely mention the file are
 * never touched. Everything else in the text is preserved exactly. A command that does
 * not visibly run the installer (e.g. a wrapper script) is returned unchanged.
 *
 * @param {string} cmd           the install command (may use {installer})
 * @param {string} installerPath local path of the uploaded installer (its file name is matched)
 * @returns {{ cmd: string, added: boolean }}
 */
function addConsentFlag(cmd, installerPath) {
  const text = String(cmd || '');
  const base = path.basename(String(installerPath || ''));
  if (!text.trim() || !base) return { cmd: text, added: false };

  const isInstaller = (w) => w === '{installer}' || w === base || w.endsWith('/' + base);
  const skippable = (w) => w === 'sudo' || w === 'bash' || w === 'sh' || w.startsWith('-');

  // Capturing group keeps the separators, so even indexes are commands, odd are separators.
  const parts = text.split(/(&&|\|\||;|\|)/);
  for (let i = 0; i < parts.length; i += 2) {
    const seg = parts[i];
    const words = [...seg.matchAll(/\S+/g)].map((m) => ({ w: m[0], end: m.index + m[0].length }));
    let k = 0;
    while (k < words.length && skippable(words[k].w)) k++;
    if (k >= words.length || !isInstaller(words[k].w)) continue;

    if (words.slice(k + 1).some((x) => x.w === '-c')) return { cmd: text, added: false };
    parts[i] = seg.slice(0, words[k].end) + ' -c' + seg.slice(words[k].end);
    return { cmd: parts.join(''), added: true };
  }
  return { cmd: text, added: false };
}

module.exports = { addConsentFlag, DEFAULT_LINUX_INSTALL_CMD };
