/** The device keys a record lists for one person, removed ones included (spec 01 §3, 06 §5). Versions up to 0.4.0 refuse a record with more than 32. */
export const MAX_LISTED_DEVICES = 64;
/** Whether the record can list another device for this person. Asked before anything is made for one. */
export const roomForDevice = (record: { devices: Record<string, readonly string[]> }, person: string): boolean => (record.devices[person] ?? []).length < MAX_LISTED_DEVICES;
