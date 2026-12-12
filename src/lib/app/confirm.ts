// The confirmation port (spec 01 §2 "Confirming in Fathom"; M2 plan Task 5 ruling, Task 9). My Signet signs Fathom's kinds without a tap, so Fathom
// asks the person itself before every family record version after first run, every identity removal and every guardian link, naming the change.
// The UI fulfils the port (Tasks 14 and 19 draw the dialog, behind the app lock when one is set); src/lib/app only asks. First run's two
// record versions are confirmed by the setup action itself and never come here.

/** What the person is asked to confirm. Each names the change in the terms the dialog shows; none carries a key or a secret. */
export type Confirmation =
  /** Register a fixed audience in the family record; guardian readers are always included. */
  | { kind: 'calendar-audience'; members: readonly string[] }
  /** Names and colours in the family record, signed by its managing guardian (spec 01 §3). */
  | { kind: 'edit-member'; person: string; name: string; colour: string; nextName: string; nextColour: string }
  /**
   * Changing the storage mode (spec 05 §1): `from` is the mode now, `mode` the one chosen, with the relays and media servers it will use. Mode 2 shows the
   * plain media warning when any media server is named; mode 1 says that sync stops for every device.
   */
  | { kind: 'storage-mode'; from: 1 | 2 | 3; mode: 1 | 2; relays: readonly string[]; media: readonly string[] }
  /** Adding a child (spec 01 §5): the guardian links and the record version that adds the child, its vault and (profile now) its device. */
  | {
      kind: 'add-child';
      name: string;
      birth: string;
      colour: string;
      /** The names of the guardians who will each be linked to the child (one link per guardian, 01 §5). */
      guardians: readonly string[];
      /** `skip`: the guardian's keys are on a Heartwood without the phone-served route (02 §3); no link is signed and the child's work stays "not yet confirmed". */
      links: 'sign' | 'skip';
      /** A child profile on this device is made now (02 §3), so the record version lists its device. */
      profile: boolean;
    }
  /**
   * Adding another guardian to the family (spec 01 §6; M4 task 11c): the record version that names them. With children (`children`, their names), they become a
   * guardian of every child: each child's Signet signs a guardian link to them, and each child's keys are locked to them. An invite follows.
   */
  | { kind: 'add-guardian'; name: string; children: readonly string[] }
  /** Adding the vault of a guardian whose invite reply checked out (spec 01 §6 step 6, the two-step join; M4 task 11c): the record version that lists it. */
  | { kind: 'guardian-vault'; name: string }
  /** A record version that lists a child's new device (a child profile made for a child who is already in the family). */
  | { kind: 'child-device'; name: string; person: string }
  /**
   * A record version that lists a member's new device (spec 02 §2 "Recovery also removes the key it replaces"): the member's device bound itself (a restore or a
   * re-key) and the managing guardian's profile offers to list it. `person` is the member, `device` the new device key.
   */
  | { kind: 'list-device'; name: string; person: string; device: string }
  /**
   * Removing a child's old device that a guardian's recovery left (spec 02 §2, §4 rule 7): the guardian has no guardian link from the child, so the recovery could not close its
   * last facts; a device removal at its last batch cuts `count` facts of the child's that no batch covers.
   */
  | { kind: 'cut-child-device'; name: string; person: string; device: string; count: number;
      /** A device of the child the guardian chose to remove (02 §4, 04 §6; M4 task 10), not one a recovery left: its keys change too. */
      chosen?: true }
  /**
   * Removing one of this person's own other devices (spec 02 §4, 04 §6): a device removal at its last batch, then new keys for every vault it held, the new
   * fingerprints in the family record (this confirmation covers that record version, 01 §2), and the reminder to disconnect `npub` in My Signet.
   */
  | { kind: 'remove-device'; name: string; device: string; /** The short npub My Signet lists its connection under, or null when Fathom cannot say (spec 02 §4). */ npub: string | null }
  /** Making this guardian's profile on a shared tablet signer-only (02 §3, 01 §4; M4 task 10): it keeps only the signer connection for the children's batches. */
  | { kind: 'signer-only' }
  /** Removing a child's profile from this device (spec 02 §4): a device removal at the child device's last batch. */
  | {
      kind: 'remove-child-profile';
      name: string;
      person: string;
      /** The child's device key: the removal is of this device. */
      device: string;
      /** The child's work after its last batch is dropped (the guardian chose to remove without a closing batch); otherwise a closing batch covers it first. */
      dropsUnconfirmedWork: boolean;
    };

/**
 * Resolves true when the person confirms, false when they decline or dismiss the dialog. `signal` aborts when the session closes (spec 15 §3 closing
 * clears memory): the UI must dismiss the dialog and settle (reject or resolve false) at once; the flows read an answer that comes with an aborted signal as
 * "the session closed", never as a decline, and ask again when the work resumes.
 */
export type Confirm = (request: Confirmation, signal: AbortSignal) => Promise<boolean>;
