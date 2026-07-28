'use strict';
/**
 * Hand-rolled pino-style logger: one JSON object per line on stdout
 * (stderr for error level). No dependencies.
 */
function write(level, obj) {
  const line = JSON.stringify({ level, time: new Date().toISOString(), ...obj });
  (level === 'error' ? process.stderr : process.stdout).write(line + '\n');
}

module.exports = {
  info: (obj) => write('info', typeof obj === 'string' ? { msg: obj } : obj),
  error: (obj) => write('error', typeof obj === 'string' ? { msg: obj } : obj),
};
