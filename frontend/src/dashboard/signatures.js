// The documents that wait on ME, from GET /esign/mine: one still with an
// earlier signer is in that list too (`myTurn` false), and is nobody's to sign
// yet. Home's count, its To Sign link and the Signatures Needed tile read this.
export const toSignNow = (sigs) => (Array.isArray(sigs) ? sigs : (sigs?.requests || sigs?.items || []))
  .filter((s) => s?.myTurn !== false);
