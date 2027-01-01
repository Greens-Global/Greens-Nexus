// Ticket intake, Aug 2026: the application picked at step 1 decides the service
// area, and the service area decides which extra questions step 2 asks. These
// cover the config layer and the two behaviours that are easy to get wrong -
// group-headers in the app picker, and a required field whose option list is
// empty (an inescapable form).
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { SearchSelect } from '../tasks/components';
import {
  SERVICE_AREAS, SERVICE_FIELDS, serviceAreaLabel, withDynamicOptions,
  intakeFields, TYPE_FIELDS, TICKET_TYPE_ORDER, TICKET_TYPE_META, NO_RECORDING_TYPES,
  serviceFieldApplies, HELP_TOPICS, helpGroupFor, topicArea,
  topicOptions, helpWithLabel, HELP_SUBTOPIC_KEY,
} from './ticketMeta';

describe('service areas', () => {
  it('keeps General as the fallback every unmapped app resolves to', () => {
    expect(SERVICE_AREAS.some((a) => a.key === 'general')).toBe(true);
  });

  it('has a unique key per area', () => {
    const keys = SERVICE_AREAS.map((a) => a.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('names an area, and says nothing for one it does not know', () => {
    expect(serviceAreaLabel('security')).toBe('Security & Cameras');
    expect(serviceAreaLabel('')).toBe('');
    expect(serviceAreaLabel(undefined)).toBe('');
    expect(serviceAreaLabel('not-an-area')).toBe('');
  });

  it('only defines fields for areas that exist', () => {
    const known = new Set(SERVICE_AREAS.map((a) => a.key));
    Object.keys(SERVICE_FIELDS).forEach((k) => expect(known.has(k)).toBe(true));
  });

  it('prefixes every service field key, so it can never collide with a type field', () => {
    const typeKeys = new Set(Object.values(TYPE_FIELDS).flat().map((f) => f.key));
    Object.values(SERVICE_FIELDS).flat().forEach((f) => {
      expect(f.key.startsWith('svc_')).toBe(true);
      expect(typeKeys.has(f.key)).toBe(false);
    });
  });

  it('asks at most two questions in any one area', () => {
    Object.values(SERVICE_FIELDS).forEach((fields) => expect(fields.length).toBeLessThanOrEqual(2));
  });
});

// Intake asks none of these any more; a ticket that answered one still shows it.
describe('service questions and the types they belong to', () => {
  it('keeps the retired account question, so its answers read back', () => {
    expect(SERVICE_FIELDS.email.find((f) => f.key === 'svc_account')?.retired).toBe(true);
  });

  it('only ever names types that exist', () => {
    // Defined, not necessarily offered: a type retired from intake still
    // has tickets that read their answers back through these.
    const defined = Object.keys(TICKET_TYPE_META);
    Object.values(SERVICE_FIELDS).flat().forEach((f) => {
      (f.types || []).forEach((t) => expect(defined, `${f.key} -> ${t}`).toContain(t));
    });
  });

  it('agrees with serviceFieldApplies, which is what the drawer reads back with', () => {
    const facility = SERVICE_FIELDS.security[0];
    expect(serviceFieldApplies(facility, 'incident')).toBe(true);
    expect(serviceFieldApplies(facility, 'change_request')).toBe(false);
    const folder = SERVICE_FIELDS.files[0];
    expect(serviceFieldApplies(folder, 'change_request')).toBe(true);
    expect(serviceFieldApplies(folder, 'other')).toBe(false);
  });
});

describe('dynamic options', () => {
  const sites = [{ id: '1', name: 'Escondido (GSE)' }, { id: '2', name: 'Murrieta (GSM)' }];

  it('fills a site-backed select from the work-site list', () => {
    const [facility] = withDynamicOptions(SERVICE_FIELDS.storageops, { sites });
    expect(facility.options).toEqual(['Escondido (GSE)', 'Murrieta (GSM)']);
    expect(facility.req).toBe(true);
  });

  it('drops the requirement when there are no sites - a required field with nothing to pick is an inescapable form', () => {
    const [facility] = withDynamicOptions(SERVICE_FIELDS.security, { sites: [] });
    expect(facility.options).toEqual([]);
    expect(facility.req).toBe(false);
  });

  it('survives being called with no sites argument at all', () => {
    const [facility] = withDynamicOptions(SERVICE_FIELDS.network);
    expect(facility.options).toEqual([]);
    expect(facility.req).toBe(false);
  });

  it('leaves fields that carry their own options alone', () => {
    const [device] = withDynamicOptions(SERVICE_FIELDS.hardware, { sites });
    expect(device.options).toContain('Printer');
    expect(device.req).toBe(true);
  });

  it('does not mutate the definitions it was given', () => {
    const before = SERVICE_FIELDS.storageops;
    withDynamicOptions(before, { sites });
    expect(before[0].options).toBeUndefined();
  });
});

// Aug 31 2026: every question rewritten for someone who does not work in IT.
// Sep 30 2026 (Neil): five types - Service Request and Change / Enhancement
// left intake. The rules that must not regress are (a) the five are offered,
// (b) nothing asks for developer-speak any more, and (c) no definition was
// DELETED - a retired one still has to render the answer an old ticket holds.
describe('intake types', () => {
  const INTAKE = ['incident', 'bug', 'feature_request', 'access_request', 'other'];

  it('offers the five, Incident first (Neil, Sep 30)', () => {
    expect(TICKET_TYPE_ORDER).toEqual(INTAKE);
  });

  it('gives every offered type a label and a plain-English hint', () => {
    TICKET_TYPE_ORDER.forEach((t) => {
      expect(TICKET_TYPE_META[t].label).toBeTruthy();
      expect(TICKET_TYPE_META[t].hint).toBeTruthy();
    });
  });

  it('asks at most four questions per type, and at most two required', () => {
    TICKET_TYPE_ORDER.forEach((t) => {
      const f = intakeFields(t);
      // Incident takes a fifth, optional one (Neil, Oct 28 2026: "Can you
      // keep working?" - with Who is affected? it sets the priority).
      expect(f.length, `${t} question count`).toBeLessThanOrEqual(t === 'access_request' || t === 'incident' ? 5 : 4);
      expect(f.filter((x) => x.req).length, `${t} required count`).toBeLessThanOrEqual(2);
    });
  });

  it('no longer asks anyone for developer-speak', () => {
    const asked = TICKET_TYPE_ORDER.flatMap((t) => intakeFields(t).map((f) => f.key));
    ['severity', 'browser', 'os', 'actualResult', 'environment', 'riskAssessment',
      'rollbackPlan', 'downtimeRequired', 'affectedSystem', 'affectedService',
      'affectedUsers', 'workaroundAvailable', 'workaroundDetail', 'estimatedCost',
      'location', 'approver', 'managerApproval', 'startDate',
    ].forEach((k) => expect(asked, `still asks ${k}`).not.toContain(k));
  });

  it('never shows a raw "Business Justification" style label', () => {
    const labels = TICKET_TYPE_ORDER.flatMap((t) => intakeFields(t).map((f) => f.label));
    expect(labels).not.toContain('Business Justification');
    expect(labels).not.toContain('Steps to Reproduce');
    expect(labels).not.toContain('Delivery Location');
  });

  it('stops asking for the app in a text box, on every type that did', () => {
    expect(intakeFields('bug').map((f) => f.key)).not.toContain('module');
    expect(intakeFields('access_request').map((f) => f.key)).not.toContain('application');
    expect(intakeFields('incident').map((f) => f.key)).not.toContain('affectedService');
    expect(intakeFields('change_request').map((f) => f.key)).not.toContain('affectedSystem');
  });

  it('retires definitions rather than deleting them, so old answers still render', () => {
    const retired = (t, k) => TYPE_FIELDS[t].find((f) => f.key === k)?.retired;
    expect(retired('bug', 'module')).toBe(true);
    expect(retired('bug', 'severity')).toBe(true);
    expect(retired('bug', 'actualResult')).toBe(true);
    expect(retired('access_request', 'application')).toBe(true);
    expect(retired('access_request', 'environment')).toBe(true);
    expect(retired('change_request', 'rollbackPlan')).toBe(true);
    expect(retired('incident', 'workaroundAvailable')).toBe(true);
    expect(retired('service_request', 'location')).toBe(true);
  });

  it('keeps a retired radio on its original options, so stored values still match', () => {
    expect(TYPE_FIELDS.bug.find((f) => f.key === 'severity').options)
      .toEqual(['Minor', 'Major', 'Critical', 'Blocker']);
    expect(TYPE_FIELDS.access_request.find((f) => f.key === 'accessType').options)
      .toEqual(['Read', 'Write', 'Admin']);
  });

  it('asks each type the question that defines it', () => {
    expect(intakeFields('incident').map((f) => f.key)).toEqual(
      ['impact', 'blocking', 'occurredAt', 'workedBefore', 'errorMessage']);
    expect(intakeFields('bug').map((f) => f.key)).toEqual(
      ['stepsToReproduce', 'expectedResult', 'reproducibility', 'errorMessage']);
    expect(intakeFields('service_request').map((f) => f.key)).toEqual(
      ['requestedService', 'requestedFor', 'businessJustification', 'requiredBy']);
    expect(intakeFields('access_request').map((f) => f.key)).toEqual(
      ['requestKind', 'user', 'accessType', 'reason', 'endDate']);
    expect(intakeFields('change_request').map((f) => f.key)).toEqual(
      ['currentConfiguration', 'requestedChange', 'reason', 'implementationDate']);
    expect(intakeFields('feature_request').map((f) => f.key)).toEqual(
      ['currentProblem', 'proposedSolution']);
    expect(intakeFields('other')).toEqual([]);
  });

  it('offers screen recording only for the two types you can demonstrate', () => {
    const canRecord = TICKET_TYPE_ORDER.filter((t) => !NO_RECORDING_TYPES.includes(t));
    expect(canRecord).toEqual(['incident', 'bug']);
  });
});

// The app picker is a SearchSelect with group captions. Headers must not be
// pickable - clicking "All applications" would file a ticket against a
// heading - and must not survive a search, which would leave a caption
// stranded over a group that matched nothing.
describe('grouped picker', () => {
  const OPTIONS = [
    { id: '__h1', label: 'Used by IT', header: true },
    { id: 'Egnyte', label: 'Egnyte' },
    { id: '__h2', label: 'All applications', header: true },
    { id: 'Ramp', label: 'Ramp' },
  ];
  const setup = (onPick = vi.fn()) => {
    render(<SearchSelect options={OPTIONS} value="" onPick={onPick}
      placeholder="Select application" searchPlaceholder="Search applications…" />);
    fireEvent.click(screen.getByText('Select application'));
    return onPick;
  };

  it('shows the captions above their groups', () => {
    setup();
    expect(screen.getByText('Used by IT')).toBeTruthy();
    expect(screen.getByText('All applications')).toBeTruthy();
  });

  it('does not report a caption as a pick', () => {
    const onPick = setup();
    fireEvent.click(screen.getByText('All applications'));
    expect(onPick).not.toHaveBeenCalled();
  });

  it('still picks a real application', () => {
    const onPick = setup();
    fireEvent.click(screen.getByText('Egnyte'));
    expect(onPick).toHaveBeenCalledWith('Egnyte');
  });

  it('drops the captions once you search', () => {
    setup();
    fireEvent.change(screen.getByPlaceholderText('Search applications…'), { target: { value: 'ramp' } });
    expect(screen.getByText('Ramp')).toBeTruthy();
    expect(screen.queryByText('Used by IT')).toBeNull();
    expect(screen.queryByText('All applications')).toBeNull();
  });
});

// Sep 30 2026 (Neil): "What do you need help with?" lists the topics of the
// department picked above it - IT things for IT, maintenance for Construction.
describe('help topics', () => {
  const GROUPS = [
    { label: 'IT Support', departments: ['it', 'it support'], topics: [{ name: 'Nexus', area: 'tasks' }, { name: 'Printer or Scanner', area: 'hardware' }] },
    { label: 'Construction', departments: ['construction'], topics: [{ name: 'Plumbing or Water Leak', area: 'facilities' }] },
  ];
  const load = () => { HELP_TOPICS.length = 0; HELP_TOPICS.push(...GROUPS); };

  it('finds a department\'s list by its name, in any case', () => {
    load();
    expect(helpGroupFor('IT Support').label).toBe('IT Support');
    expect(helpGroupFor('  Construction ').label).toBe('Construction');
  });

  it('has no list for a department nobody set one up for', () => {
    load();
    expect(helpGroupFor('Accounting')).toBeNull();
    expect(helpGroupFor('')).toBeNull();
  });

  it('files a topic under its own area, and a typed answer under none', () => {
    load();
    expect(topicArea('plumbing or water leak')).toBe('facilities');
    expect(topicArea('Printer or Scanner')).toBe('hardware');
    expect(topicArea('Front gate keypad')).toBe('');
  });

  it('never offers IT topics to Construction', () => {
    load();
    expect(helpGroupFor('construction').topics.map((t) => t.name)).not.toContain('Nexus');
  });
});

// Oct 1 2026 (Neil): a topic may have an optional "Which one?" level -
// Microsoft -> Outlook. Stored on typeFields.svc_helpSubtopic.
describe('help topic sub-options', () => {
  const GROUPS = [
    { label: 'IT', departments: ['it'], topics: [
      { name: 'Microsoft (Outlook, Teams, OneDrive)', area: 'email', options: ['Outlook', 'Teams'] },
      { name: 'Egnyte', area: 'files' }] },
  ];
  const load = () => { HELP_TOPICS.length = 0; HELP_TOPICS.push(...GROUPS); };

  it("lists a topic's sub-options, in any case, and none for a topic without them", () => {
    load();
    expect(topicOptions('microsoft (outlook, teams, onedrive)')).toEqual(['Outlook', 'Teams']);
    expect(topicOptions('Egnyte')).toEqual([]);
    expect(topicOptions('Front gate keypad')).toEqual([]);
    expect(topicOptions('')).toEqual([]);
  });

  it("can be scoped to one department's group", () => {
    load();
    expect(topicOptions('Microsoft (Outlook, Teams, OneDrive)', { topics: [] })).toEqual([]);
  });

  it('shows the topic with its sub-option wherever Help With is shown', () => {
    expect(helpWithLabel({ application: 'Microsoft', typeFields: { [HELP_SUBTOPIC_KEY]: 'Outlook' } })).toBe('Microsoft / Outlook');
    expect(helpWithLabel({ application: 'Egnyte', typeFields: {} })).toBe('Egnyte');
    expect(helpWithLabel({ application: '', typeFields: { [HELP_SUBTOPIC_KEY]: 'Outlook' } })).toBe('');
  });

  it('keeps the sub-option under an svc_ key, so a department change clears it and a type change keeps it', () => {
    expect(HELP_SUBTOPIC_KEY.startsWith('svc_')).toBe(true);
  });
});
