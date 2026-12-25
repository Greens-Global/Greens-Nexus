# Department Teams - Setup

New people join their department's team in Microsoft Teams by themselves (Neil,
12/24/2026). Nothing is added until the Entra app may manage team members: one
admin step in the Azure portal, no code and no deploy.

## The permissions to add (one time)

Entra app registration used by Nexus (the same app as Mail.Send and
Calendars.ReadWrite - `AZURE_CLIENT_ID` on the server).

1. Azure portal > **Microsoft Entra ID** > **App registrations** > the Nexus app.
2. **API permissions** > **Add a permission** > **Microsoft Graph** >
   **Application permissions** (NOT Delegated).
3. Check these three, then **Add permissions**:
   - **TeamMember.Read.All** - read who is in a team.
   - **TeamMember.ReadWriteNonOwnerRole.All** - add and remove members. It
     cannot make or change an owner.
   - **ChannelMember.ReadWrite.All** - read and change who is in a private channel.
4. Press **Grant admin consent for Greens Global** > **Yes**. The Status column
   must read "Granted for Greens Global" on all three.

These permissions cover every team in the organization, not only the ones Nexus
uses. Nexus itself only touches a team or channel set on a department.

## Check that it works

Settings > Companies > a company > Departments > Change under Operations. Until
the permission is there the sheet says "Nobody is being added right now" and
why. Once Microsoft has applied the consent, that line goes away and the people
read "In the team".

**The first pass also adds people who already work here** and are missing from
their department's team, up to 20 every 5 minutes. To hold it back, turn
Department Teams off under Workflows > Automations before granting the consent.

## What the code does (`backend/department_teams.py`)

- A department carries its team and, for each PRIVATE channel, the job titles
  that also join it (level left off: "Area Manager" is I, II and III). Every
  other channel comes with the team. Only an Administrator changes it, and only
  to a team or private channel they are in themselves.
- Every 5 minutes it compares the active people of each department with
  `department_team_members` and adds who is missing. The private channel waits
  one pass after the team.
- Someone with no Microsoft account yet reads "Waiting" and is tried again every
  15 minutes.
- Someone who leaves or changes department comes out **only if Nexus put them
  in**. It never takes out an owner or anyone added by hand, never adds a guest,
  and never puts back someone taken out by hand. Changing the setting takes
  nobody out.
- The onboarding step "Teams Channels And Groups Added" ticks itself once the
  person is in the team and every private channel their title opens.
- Dev never writes to Teams.

## If something looks wrong

| The sheet says | What to do |
|---|---|
| Microsoft has not given Nexus permission... | The three permissions above, with admin consent |
| Waiting - Microsoft has no account for ... | Create the account, or correct the Work Email in People |
| Could not be added - Microsoft no longer has this team | Pick the team again |
| Could not be added - Microsoft answered 404 | Check that the account is enabled and has a Teams license |
