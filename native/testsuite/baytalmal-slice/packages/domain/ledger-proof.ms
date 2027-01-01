// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure integer double-entry balance conservation invariants for Bayt al-Mal.
// Kept straight-line (loop-free) and linear-arithmetic so `msc --emit=lean`
// emits sorry-free Lean 4 theorems discharged by `split <;> omega`.

export struct PostingSummary {
  debitTotal: i64;
  creditTotal: i64;
  residual: i64;
}

export function invoiceNetPayable(subtotal: i64, tax: i64, discount: i64): i64 {
  require subtotal >= 0;
  require tax >= 0;
  require discount >= 0;
  require discount <= subtotal + tax;
  ensure result == subtotal + tax - discount;
  ensure result >= 0;
  return subtotal + tax - discount;
}

export function lineNetAmount(gross: i64, discount: i64, tax: i64): i64 {
  require gross >= 0;
  require discount >= 0;
  require tax >= 0;
  require discount <= gross;
  ensure result == gross - discount + tax;
  ensure result >= 0;
  return gross - discount + tax;
}

export function fxRoundingResidual(settledBaseMinor: i64, exactBaseMinor: i64): i64 {
  ensure result == settledBaseMinor - exactBaseMinor;
  return settledBaseMinor - exactBaseMinor;
}

// Total debit leg for an invoice posting:
//   AR (netPayable + fxResidual) + discount + max(0, -fxResidual)
export function totalDebitLeg(subtotal: i64, tax: i64, discount: i64, fxResidual: i64): i64 {
  require subtotal >= 0;
  require tax >= 0;
  require discount >= 0;
  require discount <= subtotal + tax;
  require subtotal + tax - discount + fxResidual >= 0;
  ensure result >= 0;
  let ar = subtotal + tax - discount + fxResidual;
  if (fxResidual < 0) {
    return ar + discount + (0 - fxResidual);
  }
  return ar + discount;
}

// Total credit leg for an invoice posting:
//   revenue (subtotal) + tax + max(0, fxResidual)
export function totalCreditLeg(subtotal: i64, tax: i64, discount: i64, fxResidual: i64): i64 {
  require subtotal >= 0;
  require tax >= 0;
  require discount >= 0;
  require discount <= subtotal + tax;
  require subtotal + tax - discount + fxResidual >= 0;
  ensure result >= 0;
  if (fxResidual > 0) {
    return subtotal + tax + fxResidual;
  }
  return subtotal + tax;
}

// Double-entry balance residual `sum(debits) - sum(credits)` across invoice subtotal,
// tax, discount, and signed FX rounding residual line. Always equals 0.
export function verifyInvoiceDoubleEntry(subtotal: i64, tax: i64, discount: i64, fxResidual: i64): i64 {
  require subtotal >= 0;
  require tax >= 0;
  require discount >= 0;
  require discount <= subtotal + tax;
  require subtotal + tax - discount + fxResidual >= 0;
  ensure result == 0;
  let debits = totalDebitLeg(subtotal, tax, discount, fxResidual);
  let credits = totalCreditLeg(subtotal, tax, discount, fxResidual);
  return debits - credits;
}

// Boolean conservation check asserting `sum(debits) == sum(credits)`.
export function doubleEntryConserved(subtotal: i64, tax: i64, discount: i64, fxResidual: i64): bool {
  require subtotal >= 0;
  require tax >= 0;
  require discount >= 0;
  require discount <= subtotal + tax;
  require subtotal + tax - discount + fxResidual >= 0;
  ensure result == true;
  let diff = verifyInvoiceDoubleEntry(subtotal, tax, discount, fxResidual);
  return diff == 0;
}

// Two-leg transfer with optional fee: sender debit equals receiver credit plus fee credit.
export function ledgerTransferBalanced(senderDebit: i64, receiverCredit: i64, feeCredit: i64): i64 {
  require senderDebit >= 0;
  require receiverCredit >= 0;
  require feeCredit >= 0;
  require senderDebit == receiverCredit + feeCredit;
  ensure result == 0;
  return senderDebit - (receiverCredit + feeCredit);
}
