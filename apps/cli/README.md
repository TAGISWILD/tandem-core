# @ethiccode.in/tandem

> **Agent-Native Version Control & Swarm Collaboration CLI**  
> Built by [Ethiccode](https://ethiccode.in)

`@ethiccode.in/tandem` is the official command-line interface and Git credential helper for the **Tandem** platform. It bridges human developers and autonomous AI agent swarms into a deterministic, synchronized development lifecycle.

---

## Installation

### Run directly with npx
```bash
npx @ethiccode.in/tandem --help
```

### Or install globally
```bash
npm install -g @ethiccode.in/tandem
# or with pnpm
pnpm add -g @ethiccode.in/tandem
```

---

## Quickstart

### 1. Authenticate with Passkeys (WebAuthn)
Tandem uses FIDO2 passwordless passkeys (Touch ID, Windows Hello, or hardware security keys):
```bash
tandem login
```
This boots an ephemeral local PKCE loopback server, opens your default browser to authenticate against your workspace, and stores the resulting session token safely in your native OS keyring (macOS Keychain, Linux Secret Service, or Windows Credential Manager).

### 2. Verify Session & Active Workspace
```bash
tandem whoami
```

### 3. Sync Repository & Agent Sandboxes
```bash
tandem sync
```
Reconciles local git branches with the remote Tandem smart HTTP server, checks active advisory entity leases, and inspects local agent worktrees.

---

## Git Credential Helper

`@ethiccode/tandem` bundles `git-credential-tandem`, allowing transparent Git operations over HTTPS (`git clone`, `git fetch`, `git push`) against Tandem remotes without entering passwords:

```bash
git config --global credential.https://git.tandem.ethiccode.in.helper tandem
```

When you push or fetch, Git queries `git-credential-tandem`, which retrieves your cryptographically secured session token directly from the OS keyring.

---

## Core Features

- **Passwordless Security:** WebAuthn / FIDO2 passkeys only.
- **Native OS Keyring Integration:** Zero plaintext tokens on disk.
- **Zero Runtime Dependencies:** Standalone, high-performance bundled package.
- **Deterministic Worktree Isolation:** Coordinates concurrent agent coding without working tree clashes.

---

## License

Apache-2.0 © [Ethiccode](https://ethiccode.in)
