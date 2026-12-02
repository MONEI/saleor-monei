const currencies = new Set(Intl.supportedValuesOf("currency"));

export function isTwoDecimalCurrency(currency: string): boolean {
  if (!currencies.has(currency)) return false;
  const format = new Intl.NumberFormat("en", { style: "currency", currency });
  return format.resolvedOptions().maximumFractionDigits === 2;
}

export function toMinorUnits(amount: number | string, currency: string): number {
  if (!isTwoDecimalCurrency(currency)) throw new RangeError("Unsupported currency precision");

  const decimal = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(amount));
  if (!decimal) throw new RangeError("Expected an amount with at most two decimal places");

  const [, whole, fraction = ""] = decimal;
  const minor = Number(whole + fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(minor)) throw new RangeError("Amount is too large");
  return minor;
}

export function toMajorUnits(amount: number, currency: string): number {
  if (!isTwoDecimalCurrency(currency)) throw new RangeError("Unsupported currency precision");
  if (!Number.isSafeInteger(amount) || amount < 0) throw new RangeError("Invalid minor amount");
  return amount / 100;
}
