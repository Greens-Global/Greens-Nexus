// Build Mode is OFF for everyone (Neil, 12/31/2026: nobody uses it; it may come
// back when Nexus goes live as a customer-facing product). false: nobody is
// asked about it, so its menu row, hotkey, chip, pins and Send To Claude Code
// on a ticket are gone whatever a person's grant says. Point At It on Create a
// Ticket is the ticket's own and stays. To bring it back see
// .claude/rules/build-mode.md.
export const BUILD_MODE_ON = false;
