/**
 * What a save of the studio's product form says of the form as it was opened (issue #4165; lib/store.ts, ProductEditBase):
 * the fields as they were, and `tried`, those an earlier save of this same form had changed. The creator may not have
 * been told how that save ended, and it may have been written: a field typed back as it was opened is then a change.
 * `tried` is the form's own, kept from one save to the next and emptied when a form is opened.
 */
export function editBase(payload: Record<string, unknown>, opened: Record<string, unknown>, tried: Set<string>): Record<string, unknown> {
  const before = [...tried];
  for (const field of Object.keys(payload)) if (JSON.stringify(payload[field]) !== JSON.stringify(opened[field])) tried.add(field);
  return { ...opened, tried: before };
}
