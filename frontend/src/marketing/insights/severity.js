import { C } from '../theme'

// A finding's priority as plain colored words on its own line - never a chip
// (no "Claude rectangle", Neil 11/17/2026). Red for High, the warning yellow's
// ink for Medium, gray for Low.
export const SEVERITY_COLOR = { High: C.red600, Medium: C.amber700, Low: C.gray500 }

export const priorityLine = (insight) => `${insight.severity} Priority - ${insight.category}`
