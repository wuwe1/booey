// Which daemon port the extension dials. Pure, so test/port.test.ts can run it.
//
// Precedence, first match wins:
//   1. `booey.json` shipped inside this extension directory: { "port": N }
//      (written by `booey ext prepare --port N`)
//   2. DEFAULT_PORT
// The popup has no port setting, so there is no stored value to rank.
// A missing, unparsable, or out-of-range `port` falls through to the next rule.

function resolvePort(config, fallback) {
  const p = config && config.port;
  if (Number.isInteger(p) && p >= 1 && p <= 65535) return p;
  return fallback;
}
