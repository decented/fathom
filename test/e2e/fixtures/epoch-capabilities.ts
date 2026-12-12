import { createRecordCapabilitiesFixture } from './record-capabilities';
export function createEpochCapabilitiesFixture(endpoint: string) { return createRecordCapabilitiesFixture(endpoint, 'owner-family-epochs'); }
export type EpochCapabilitiesFixture = Awaited<ReturnType<typeof createEpochCapabilitiesFixture>>;
