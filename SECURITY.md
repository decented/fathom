# Security policy

## Reporting a vulnerability

Please report a vulnerability privately, through GitHub's private vulnerability reporting on this repository: open the Security tab and choose "Report a vulnerability". Do not open a public issue for it.

Please include:

- what you found and where (file, function or screen);
- the steps or a small example that shows it;
- what an attacker could do with it, and what they would need first;
- the version or commit you looked at, and the platform (web, Android, desktop).

Fathom is in early development and is looked after by volunteers. There is no promise of a response time, but a report sent this way reaches the maintainers and will be read.

## Scope

In scope:

- the app's code in this repository, and its build;
- how keys are generated, stored, wrapped and used;
- the sync paths (relays, media servers, device setup) and the signer paths (Signet sign-in, bunker and Android signer links).

Out of scope, because they have their own maintainers and should be told directly:

- third-party relays and media servers;
- AI services the app can send text to;
- My Signet and the other signer apps.

If a problem sits in the way Fathom uses one of these, it is in scope; the weakness inside the other project is not.

## Supported versions

No installable app has been published. Only the latest commit on the main branch is looked at.
