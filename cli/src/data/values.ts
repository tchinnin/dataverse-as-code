/** Column values: what each type accepts, and when the environment already holds it. */
import { PyDate, PyDateTime, PyError, PyFloat, equal, isNumber, length, sortValues, str, toFloat, toInt, truthy } from '../core/python.ts';
import type { Value } from '../core/python.ts';
import { formatValue } from './model.ts';

const NUMBERS = ['DecimalType', 'DoubleType', 'MoneyType'];
const DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?\n?$/;

const isText = (v: Value): boolean => typeof v === 'string';
const isInteger = (v: Value): boolean => typeof v === 'number' || typeof v === 'bigint';

/** The types the tool writes, as `AttributeTypeName`. */
const TYPES = new Map<string, { accepts: (v: Value) => boolean; hint: string }>([
  ['StringType', { accepts: isText, hint: 'a string (quote numbers)' }],
  ['MemoType', { accepts: isText, hint: 'a string (quote numbers)' }],
  ['IntegerType', { accepts: isInteger, hint: 'an integer' }],
  ['BigIntType', { accepts: isInteger, hint: 'an integer' }],
  ['PicklistType', { accepts: isInteger, hint: 'an integer option value' }],
  ['StatusType', { accepts: isInteger, hint: 'an integer status value' }],
  ...NUMBERS.map((type) => [type, { accepts: (v: Value) => isInteger(v) || v instanceof PyFloat, hint: 'a number' }] as const),
  ['BooleanType', { accepts: (v) => typeof v === 'boolean', hint: 'true or false' }],
  ['DateTimeType', {
    accepts: (v) => typeof v === 'string' && DATE.test(v), hint: 'an ISO date (2024-01-31) or a UTC date-time (2024-01-31T08:00:00Z)',
  }],
  ['MultiSelectPicklistType', { accepts: (v) => Array.isArray(v) && v.every(isInteger), hint: 'a list of integer option values' }],
]);

export const isWritable = (type: string): boolean => TYPES.has(type);

/** Why a column can't take a value. */
export function valueError(value: Value, type: string): string | null {
  const known = TYPES.get(type);
  return value === null || !known || known.accepts(value) ? null : `expects ${known.hint}, got ${formatValue(value)}`;
}

/** The value as the Web API takes it. */
export function encode(value: Value, type: string): Value {
  if (type !== 'MultiSelectPicklistType') return value;
  return Array.isArray(value) && value.length ? value.map(str).join(',') : null;
}

/** A moment of time, to compare: UTC without a zone. Throws a ValueError. */
function instant(text: string): string {
  const [, year, month, day, hour, minute, second, fraction = '', zone, sign, hours, minutes] =
    /^(\d{4})-(\d\d)-(\d\d)(?:[T ](\d\d):(\d\d)(?::(\d\d)(?:\.(\d+))?)?(Z|([+-])(\d\d):(\d\d))?)?$/.exec(text) ?? [];
  const offset = zone && zone !== 'Z' ? (Number(hours) * 60 + Number(minutes)) * (sign === '-' ? -1 : 1) : 0;
  if (year === undefined || Math.abs(offset) >= 1440) throw new PyError('ValueError', `invalid date ${text}`);
  const date = new PyDate(Number(year), Number(month), Number(day));
  const micro = Number(fraction.slice(0, 6).padEnd(6, '0'));
  return new PyDateTime(date, Number(hour ?? 0), Number(minute ?? 0), Number(second ?? 0), micro, offset).instant();
}

/** A date as part of a key: the same text however it is written. */
export function dateKey(value: Value): Value {
  if (typeof value !== 'string') return value;
  try {
    return instant(value);
  } catch (error) {
    if (error instanceof PyError && error.kind === 'ValueError') return value;
    throw error;
  }
}

function sameDate(model: Value, server: Value): boolean {
  if (typeof model !== 'string') return equal(model, server);
  // A date alone says nothing about the time.
  if (length(model) === 10) return str(server).slice(0, 10) === model;
  try {
    return instant(model) === instant(str(server));
  } catch (error) {
    if (error instanceof PyError && error.kind === 'ValueError') return equal(model, server);
    throw error;
  }
}

/** Whether a column already holds the value. No text and an empty text are the same. */
export function sameValue(model: Value, server: Value, type: string): boolean {
  if (type === 'StringType' || type === 'MemoType') return equal(truthy(model) ? model : '', truthy(server) ? server : '');
  if (type === 'MultiSelectPicklistType') {
    const held = (truthy(server) ? str(server) : '').split(',').filter((v) => v.trim()).map(toInt);
    return equal(sortValues(Array.isArray(model) ? model : []), sortValues(held));
  }
  if (model === null || server === null) return model === server;
  if (NUMBERS.includes(type) && isNumber(model)) {
    const [a, b] = [toFloat(model).value, toFloat(server).value];
    return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a));
  }
  return type === 'DateTimeType' ? sameDate(model, server) : equal(model, server);
}
