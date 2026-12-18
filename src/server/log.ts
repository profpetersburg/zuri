// Structured logging. Personal data is redacted from logs (NFR observability).
export interface Logger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export const REDACT_PATHS = [
  'req.headers.authorization', 'req.headers.cookie', 'req.headers["stripe-signature"]', 'req.headers["verif-hash"]',
  'req.headers["x-payload-digest"]', '*.email', '*.phone', '*.account', '*.code', '*.date_of_birth',
];

export const silentLogger: Logger = { info() {}, warn() {}, error() {} };
