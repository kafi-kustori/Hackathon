// Request validation (Problem Statement §7, §8.4).
// validateEvent(obj) -> null when the event is acceptable, otherwise the error code.

export const EVENT_TYPES = new Set([
  'ANALYST_VERDICT',
  'BENEFICIARY_ADD',
  'BILL_PAY',
  'CARD_TXN',
  'DEVICE_CHANGE',
  'LOGIN',
  'MFS_CASHOUT',
  'PASSWORD_RESET',
  'REMITTANCE_IN',
  'RULES_UPDATE',
  'SALARY_CREDIT',
  'SESSION_END',
  'SESSION_START',
  'SIM_SWAP',
  'TRANSFER',
]);

const SEGMENTS = new Set(['STUDENT', 'SALARIED', 'BUSINESS', 'ELDERLY', 'EXPAT_FAMILY', 'GENERAL']);
const AGE_BANDS = new Set(['18-25', '26-35', '36-45', '46-59', '60+']);
const RAILS = new Set(['NPSB', 'BEFTN', 'RTGS', 'INTERNAL']);
const ENTRY_MODES = new Set(['ONLINE', 'POS']);
const VERDICTS = new Set(['FRAUD', 'LEGIT']);

const TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\+06:00$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function absent(value) {
  return value === undefined || value === null;
}

function checkString(obj, key) {
  if (absent(obj[key])) return 'MISSING_FIELD';
  return typeof obj[key] === 'string' ? null : 'INVALID_FIELD';
}

function checkNonEmptyString(obj, key) {
  const code = checkString(obj, key);
  if (code) return code;
  return obj[key].length > 0 ? null : 'INVALID_FIELD';
}

function checkInteger(obj, key, min) {
  const value = obj[key];
  if (absent(value)) return 'MISSING_FIELD';
  if (!Number.isInteger(value)) return 'INVALID_FIELD';
  if (min !== undefined && value < min) return 'INVALID_FIELD';
  return null;
}

function checkBoolean(obj, key) {
  if (absent(obj[key])) return 'MISSING_FIELD';
  return typeof obj[key] === 'boolean' ? null : 'INVALID_FIELD';
}

function checkEnum(obj, key, allowed) {
  const code = checkString(obj, key);
  if (code) return code;
  return allowed.has(obj[key]) ? null : 'INVALID_FIELD';
}

function checkObjectField(obj, key) {
  if (absent(obj[key])) return 'MISSING_FIELD';
  return isPlainObject(obj[key]) ? null : 'INVALID_FIELD';
}

function checkTimestamp(obj, key) {
  if (absent(obj[key])) return 'MISSING_FIELD';
  return isValidTimestamp(obj[key]) ? null : 'INVALID_FIELD';
}

// Required but nullable, as counterparty.first_seen is.
function checkNullableDate(obj, key) {
  if (!(key in obj) || obj[key] === undefined) return 'MISSING_FIELD';
  if (obj[key] === null) return null;
  return isValidDateString(obj[key]) ? null : 'INVALID_FIELD';
}

function checkOptionalMemo(event) {
  if (absent(event.memo)) return null;
  return typeof event.memo === 'string' ? null : 'INVALID_FIELD';
}

function isLeapYear(year) {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function isRealDate(year, month, day) {
  if (month < 1 || month > 12 || day < 1) return false;
  const max = month === 2 && isLeapYear(year) ? 29 : DAYS_IN_MONTH[month - 1];
  return day <= max;
}

function isValidTimestamp(value) {
  if (typeof value !== 'string') return false;
  const m = TIMESTAMP_RE.exec(value);
  if (!m) return false;
  return (
    isRealDate(Number(m[1]), Number(m[2]), Number(m[3])) &&
    Number(m[4]) <= 23 &&
    Number(m[5]) <= 59 &&
    Number(m[6]) <= 59
  );
}

function isValidDateString(value) {
  if (typeof value !== 'string') return false;
  const m = DATE_RE.exec(value);
  return m !== null && isRealDate(Number(m[1]), Number(m[2]), Number(m[3]));
}

function checkCustomer(customer) {
  if (absent(customer)) return 'MISSING_FIELD';
  if (!isPlainObject(customer)) return 'INVALID_FIELD';
  return (
    checkString(customer, 'id') ||
    checkEnum(customer, 'segment', SEGMENTS) ||
    checkEnum(customer, 'age_band', AGE_BANDS) ||
    checkInteger(customer, 'account_age_days', 0) ||
    checkInteger(customer, 'last_active_days', 0) ||
    checkInteger(customer, 'avg_monthly_out', 0) ||
    checkString(customer, 'home_geo')
  );
}

function checkCounterparty(counterparty) {
  if (absent(counterparty)) return 'MISSING_FIELD';
  if (!isPlainObject(counterparty)) return 'INVALID_FIELD';
  return (
    checkString(counterparty, 'account_id') ||
    checkString(counterparty, 'bank') ||
    checkString(counterparty, 'name') ||
    checkNullableDate(counterparty, 'first_seen')
  );
}

function checkMerchant(merchant) {
  if (absent(merchant)) return 'MISSING_FIELD';
  if (!isPlainObject(merchant)) return 'INVALID_FIELD';
  return checkString(merchant, 'id') || checkString(merchant, 'category') || checkString(merchant, 'country');
}

function checkBeneficiary(beneficiary) {
  if (absent(beneficiary)) return 'MISSING_FIELD';
  if (!isPlainObject(beneficiary)) return 'INVALID_FIELD';
  return checkString(beneficiary, 'account_id') || checkString(beneficiary, 'bank') || checkString(beneficiary, 'name');
}

function checkAccounts(accounts) {
  if (absent(accounts)) return 'MISSING_FIELD';
  if (!Array.isArray(accounts)) return 'INVALID_FIELD';
  for (const account of accounts) {
    if (!isPlainObject(account)) return 'INVALID_FIELD';
    const code = checkString(account, 'account_id') || checkString(account, 'customer_id') || checkInteger(account, 'balance');
    if (code) return code;
  }
  return null;
}

function checkConfig(config) {
  if (absent(config)) return 'MISSING_FIELD';
  if (!isPlainObject(config)) return 'INVALID_FIELD';
  return (
    checkTimestamp(config, 'night_start') ||
    checkTimestamp(config, 'night_end') ||
    checkInteger(config, 'hold_capacity_per_hour', 0) ||
    checkInteger(config, 'gap_timeout_ms', 0) ||
    checkAccounts(config.accounts) ||
    checkObjectField(config, 'rules')
  );
}

const checkAmount = (event) => checkInteger(event, 'amount', 1);

// Required fields per event type (Problem Statement §7.3–7.7); memo is optional throughout.
const TYPE_CHECKS = {
  ANALYST_VERDICT: (e) => checkInteger(e, 'ref_seq', 1) || checkEnum(e, 'verdict', VERDICTS),
  BENEFICIARY_ADD: (e) => checkCustomer(e.customer) || checkBeneficiary(e.beneficiary),
  BILL_PAY: (e) =>
    checkCustomer(e.customer) || checkString(e, 'account_id') || checkAmount(e) || checkString(e, 'biller_category'),
  CARD_TXN: (e) =>
    checkCustomer(e.customer) ||
    checkString(e, 'account_id') ||
    checkAmount(e) ||
    checkString(e, 'card_id') ||
    checkMerchant(e.merchant) ||
    checkEnum(e, 'entry_mode', ENTRY_MODES),
  DEVICE_CHANGE: (e) => checkCustomer(e.customer) || checkString(e, 'old_device_id') || checkString(e, 'new_device_id'),
  LOGIN: (e) => checkCustomer(e.customer) || checkString(e, 'device_id') || checkString(e, 'geo') || checkBoolean(e, 'success'),
  MFS_CASHOUT: (e) =>
    checkCustomer(e.customer) ||
    checkString(e, 'account_id') ||
    checkAmount(e) ||
    checkString(e, 'agent_id') ||
    checkString(e, 'geo') ||
    checkOptionalMemo(e),
  PASSWORD_RESET: (e) => checkCustomer(e.customer) || checkString(e, 'device_id') || checkString(e, 'method'),
  REMITTANCE_IN: (e) =>
    checkCustomer(e.customer) || checkString(e, 'account_id') || checkAmount(e) || checkString(e, 'source_country'),
  RULES_UPDATE: (e) => checkObjectField(e, 'rules'),
  SALARY_CREDIT: (e) =>
    checkCustomer(e.customer) || checkString(e, 'account_id') || checkAmount(e) || checkString(e, 'source'),
  SESSION_END: () => null,
  SESSION_START: (e) => checkConfig(e.config),
  SIM_SWAP: (e) => checkCustomer(e.customer),
  TRANSFER: (e) =>
    checkCustomer(e.customer) ||
    checkString(e, 'account_id') ||
    checkAmount(e) ||
    checkEnum(e, 'rail', RAILS) ||
    checkString(e, 'device_id') ||
    checkString(e, 'geo') ||
    checkCounterparty(e.counterparty) ||
    checkOptionalMemo(e),
};

export function validateEvent(event) {
  if (!isPlainObject(event)) return 'MALFORMED_JSON';

  const envelope =
    checkNonEmptyString(event, 'session_id') || checkInteger(event, 'seq', 1);
  if (envelope) return envelope;

  const type = event.type;
  if (absent(type)) return 'MISSING_FIELD';
  if (typeof type !== 'string') return 'INVALID_FIELD';
  // A string that is not one of the fifteen event types is UNKNOWN_TYPE.
  if (!EVENT_TYPES.has(type)) return 'UNKNOWN_TYPE';

  const timestamps = checkTimestamp(event, 'ts') || checkTimestamp(event, 'received_at');
  if (timestamps) return timestamps;

  return TYPE_CHECKS[type](event);
}
