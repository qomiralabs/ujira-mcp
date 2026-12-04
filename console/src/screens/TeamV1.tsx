// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// The team screen on /v1: who is in the organisation with which role and
// projects, inviting a wallet, changing or ending someone's role, and
// withdrawing an invitation. Every change asks the signed in wallet to
// confirm first, at most once every five minutes. An invitation link lives
// only in the dialog that shows it, and is gone once that dialog closes.

import { useCallback, useEffect, useId, useState, type ReactNode } from 'react';

import { useApp } from '../app/context';
import { useAction, useResource } from '../app/hooks';
import { useSession } from '../app/session';
import { Dialog } from '../components/controls/Dialog';
import { Select } from '../components/controls/Select';
import {
  BrandIcon,
  ConfirmDialog,
  CopyButton,
  Empty,
  ErrorNotice,
  Field,
  Icon,
  Skeleton,
  Spinner,
  StatusPill,
} from '../components/ui';
import { ApiError, errorMessage } from '../lib/api';
import type { Project } from '../lib/auth';
import {
  canManageTeam,
  needsStepUp,
  reaches,
  ROLE_CHOICES,
  roleLabel,
  seesEveryProject,
  type Invitation,
  type Role,
  type TeamApi,
  type TeamMember,
} from '../lib/team';
import { TeamPage } from './Coming';

function dateOf(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

function short(address: string): string {
  return address.length > 14 ? `${address.slice(0, 6)}...${address.slice(-6)}` : address;
}

type Guard = (work: () => Promise<void>) => Promise<void>;

/**
 * Runs a change, and when the server asks for a wallet confirmation first,
 * asks the person for one and runs it again. Cancelling leaves it undone.
 */
function useStepUp(team: TeamApi): { guard: Guard; dialog: ReactNode } {
  const [pending, setPending] = useState<{
    readonly work: () => Promise<void>;
    readonly settle: (error?: unknown) => void;
  } | null>(null);
  const guard = useCallback<Guard>(async (work) => {
    try {
      await work();
    } catch (error) {
      if (!needsStepUp(error)) throw error;
      await new Promise<void>((resolve, reject) => {
        setPending({
          work,
          settle: (e?: unknown) => {
            if (e === undefined) resolve();
            else reject(e instanceof Error ? e : new Error(errorMessage(e)));
          },
        });
      });
    }
  }, []);
  const dialog =
    pending === null ? null : (
      <StepUpDialog
        team={team}
        onConfirmed={() => {
          setPending(null);
          pending.work().then(
            () => {
              pending.settle();
            },
            (e: unknown) => {
              pending.settle(e);
            },
          );
        }}
        onCancel={() => {
          setPending(null);
          pending.settle(
            new ApiError('STEP_UP_REQUIRED', 'Confirm with your wallet to make this change.', 403),
          );
        }}
      />
    );
  return { guard, dialog };
}

function StepUpDialog({
  team,
  onConfirmed,
  onCancel,
}: {
  team: TeamApi;
  onConfirmed: () => void;
  onCancel: () => void;
}) {
  const { wallet } = useApp();
  const titleId = useId();
  const [challenge, setChallenge] = useState<{ challengeId: string; message: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    team.stepUpChallenge().then(
      (c) => {
        if (live) setChallenge(c);
      },
      (e: unknown) => {
        if (live) setError(errorMessage(e));
      },
    );
    return () => {
      live = false;
    };
  }, [team]);

  return (
    <Dialog open className="dialog" labelledBy={titleId} dismissible={!busy} onClose={onCancel}>
      <h2 id={titleId}>Confirm with your wallet</h2>
      <div className="dialog-body">
        <p>Changes to who can act here need a fresh signature. It moves no money.</p>
        {wallet === null ? (
          <p className="muted small">Connect the wallet you signed in with, then try again.</p>
        ) : null}
        {error === null ? null : <ErrorNotice error={error} />}
      </div>
      <div className="actions dialog-actions">
        <button type="button" className="btn" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy || challenge === null || wallet === null}
          onClick={() => {
            if (challenge === null || wallet === null) return;
            // A wallet that opens a window may only do so straight from the
            // click, so the signing starts before anything is awaited.
            const signing = wallet.signMessage(challenge.message);
            setBusy(true);
            setError(null);
            void (async () => {
              try {
                await team.stepUp(challenge.challengeId, await signing);
                onConfirmed();
              } catch (e) {
                setError(errorMessage(e));
                setBusy(false);
                // A spent challenge cannot be signed again; fetch a fresh one.
                team.stepUpChallenge().then(setChallenge, () => undefined);
              }
            })();
          }}
        >
          {busy ? <Spinner /> : null}
          Sign with wallet
        </button>
      </div>
    </Dialog>
  );
}

function ProjectPicker({
  projects,
  selected,
  onChange,
  disabled,
}: {
  projects: readonly Project[];
  selected: ReadonlySet<string>;
  onChange: (next: ReadonlySet<string>) => void;
  disabled: boolean;
}) {
  return (
    <fieldset className="scopes">
      <legend>Projects they can open</legend>
      <span className="scope-checks">
        {projects.map((p) => (
          <label key={p.id} className="scope-check">
            <input
              type="checkbox"
              checked={selected.has(p.id)}
              disabled={disabled}
              onChange={(e) => {
                const next = new Set(selected);
                if (e.target.checked) next.add(p.id);
                else next.delete(p.id);
                onChange(next);
              }}
            />
            {p.name}
          </label>
        ))}
      </span>
      <p className="muted small">None ticked means no project until you add one.</p>
    </fieldset>
  );
}

function roleOptions(actorRole: string) {
  return ROLE_CHOICES.filter((r) => reaches(actorRole, r.value));
}

function InviteDialog({
  team,
  guard,
  actorRole,
  projects,
  current,
  onInvited,
  onClose,
}: {
  team: TeamApi;
  guard: Guard;
  actorRole: string;
  projects: readonly Project[];
  current: string;
  onInvited: () => void;
  onClose: () => void;
}) {
  const titleId = useId();
  const [address, setAddress] = useState('');
  const [role, setRole] = useState<Role>('developer');
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set([current]));
  const [addressError, setAddressError] = useState<string | undefined>(undefined);
  const [link, setLink] = useState<string | null>(null);
  const invite = useAction(async () => {
    await guard(async () => {
      const made = await team.invite({
        address: address.trim(),
        role,
        ...(seesEveryProject(role) ? {} : { projectIds: [...picked] }),
      });
      setLink(made.link);
      onInvited();
    });
  });

  return (
    <Dialog
      open
      className="dialog dialog-wide"
      labelledBy={titleId}
      dismissible={!invite.busy}
      onClose={onClose}
    >
      <h2 id={titleId}>{link === null ? 'Invite someone' : 'Send them this link'}</h2>
      {link === null ? (
        <form
          className="form dialog-body"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            if (!/^G[A-Z2-7]{55}$/.test(address.trim())) {
              setAddressError('Enter the Stellar address they will sign in with.');
              return;
            }
            setAddressError(undefined);
            void invite.run();
          }}
        >
          <Field
            label="Their wallet address"
            value={address}
            onChange={setAddress}
            mono
            placeholder="G..."
            autoComplete="off"
            error={addressError}
          />
          <Select
            label="Role"
            value={role}
            options={roleOptions(actorRole)}
            onChange={setRole}
            disabled={invite.busy}
          />
          {seesEveryProject(role) ? (
            <p className="muted small">Owners and admins open every project.</p>
          ) : (
            <ProjectPicker
              projects={projects}
              selected={picked}
              onChange={setPicked}
              disabled={invite.busy}
            />
          )}
          {invite.error === null ? null : <ErrorNotice error={invite.error} />}
          <div className="actions dialog-actions">
            <button type="button" className="btn" onClick={onClose} disabled={invite.busy}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={invite.busy}>
              {invite.busy ? <Spinner /> : null}
              Create invite link
            </button>
          </div>
        </form>
      ) : (
        <>
          <div className="dialog-body">
            <p>
              <strong>Copy it now. You won&rsquo;t see it again.</strong>
            </p>
            <div className="copy-row">
              <input
                aria-label="Invite link"
                className="mono"
                readOnly
                value={link}
                autoComplete="off"
                spellCheck={false}
                onFocus={(e) => {
                  e.target.select();
                }}
              />
              <CopyButton text={link} label="Copy link" />
            </div>
            <p className="muted small">It works once, for that wallet only, for 72 hours.</p>
          </div>
          <div className="actions">
            <button type="button" className="btn btn-primary" onClick={onClose}>
              Done
            </button>
          </div>
        </>
      )}
    </Dialog>
  );
}

function ChangeRoleDialog({
  team,
  guard,
  member,
  actorRole,
  projects,
  onChanged,
  onClose,
}: {
  team: TeamApi;
  guard: Guard;
  member: TeamMember;
  actorRole: string;
  projects: readonly Project[];
  onChanged: () => void;
  onClose: () => void;
}) {
  const titleId = useId();
  const startRole = ROLE_CHOICES.find((r) => r.value === member.role)?.value ?? 'viewer';
  const [role, setRole] = useState<Role>(startRole);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set(member.projectIds ?? []));
  const save = useAction(async () => {
    await guard(async () => {
      await team.changeRole(member.id, {
        role,
        ...(seesEveryProject(role) ? {} : { projectIds: [...picked] }),
      });
      onChanged();
      onClose();
    });
  });
  return (
    <Dialog
      open
      className="dialog dialog-wide"
      labelledBy={titleId}
      dismissible={!save.busy}
      onClose={onClose}
    >
      <h2 id={titleId}>Change role</h2>
      <form
        className="form dialog-body"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void save.run();
        }}
      >
        <p className="mono small">{member.address}</p>
        <Select
          label="Role"
          value={role}
          options={roleOptions(actorRole)}
          onChange={setRole}
          disabled={save.busy}
        />
        {seesEveryProject(role) ? (
          <p className="muted small">Owners and admins open every project.</p>
        ) : (
          <ProjectPicker
            projects={projects}
            selected={picked}
            onChange={setPicked}
            disabled={save.busy}
          />
        )}
        {save.error === null ? null : <ErrorNotice error={save.error} />}
        <div className="actions dialog-actions">
          <button type="button" className="btn" onClick={onClose} disabled={save.busy}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={save.busy}>
            {save.busy ? <Spinner /> : null}
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function MemberRow({
  member,
  you,
  projectNames,
  canChange,
  onChange,
  onRemove,
}: {
  member: TeamMember;
  you: boolean;
  projectNames: (ids: readonly string[]) => string[];
  canChange: boolean;
  onChange: (m: TeamMember) => void;
  onRemove: (m: TeamMember) => void;
}) {
  const label = short(member.address);
  return (
    <li className="key-row">
      <span className="key-icon" aria-hidden="true">
        <BrandIcon name="recipient" size={18} />
      </span>
      <span className="key-main">
        <span className="key-name">
          <strong className="mono">{label}</strong>
          {you ? <StatusPill tone="neutral">You</StatusPill> : null}
        </span>
        <span className="muted small">{roleLabel(member.role)}</span>
      </span>
      <ul className="key-scopes" aria-label={`Projects of ${label}`}>
        {member.projectIds === null ? (
          <li>Every project</li>
        ) : member.projectIds.length === 0 ? (
          <li>No project yet</li>
        ) : (
          projectNames(member.projectIds).map((name) => <li key={name}>{name}</li>)
        )}
      </ul>
      <span className="key-dates muted small">Joined {dateOf(member.joinedAt)}</span>
      <span className="key-action">
        {canChange ? (
          <>
            <button
              type="button"
              className="btn btn-small"
              onClick={() => {
                onChange(member);
              }}
            >
              Change role<span className="sr-only"> of {label}</span>
            </button>{' '}
            <button
              type="button"
              className="btn btn-small btn-danger-ghost"
              onClick={() => {
                onRemove(member);
              }}
            >
              Remove<span className="sr-only"> {label}</span>
            </button>
          </>
        ) : null}
      </span>
    </li>
  );
}

function InvitationRow({
  invitation,
  canWithdraw,
  onWithdraw,
}: {
  invitation: Invitation;
  canWithdraw: boolean;
  onWithdraw: (i: Invitation) => void;
}) {
  const label = short(invitation.address);
  return (
    <li className="key-row">
      <span className="key-icon" aria-hidden="true">
        <Icon name="arrow" size={18} />
      </span>
      <span className="key-main">
        <span className="key-name">
          <strong className="mono">{label}</strong>
          <StatusPill tone="neutral">{invitation.expired ? 'Expired' : 'Invited'}</StatusPill>
        </span>
        <span className="muted small">{roleLabel(invitation.role)}</span>
      </span>
      <span />
      <span className="key-dates muted small">
        {invitation.expired ? 'Ended' : 'Ends'} {dateOf(invitation.expiresAt)}
      </span>
      <span className="key-action">
        {canWithdraw ? (
          <button
            type="button"
            className="btn btn-small btn-danger-ghost"
            onClick={() => {
              onWithdraw(invitation);
            }}
          >
            Withdraw<span className="sr-only"> the invitation for {label}</span>
          </button>
        ) : null}
      </span>
    </li>
  );
}

/** The team screen, or the plan for it when the console runs without /v1 sign in. */
export function TeamScreen() {
  const { team } = useApp();
  const session = useSession();
  if (team === undefined || team === null || session === null) return <TeamPage />;
  return <TeamV1 team={team} />;
}

function TeamV1({ team }: { team: TeamApi }) {
  const session = useSession();
  const { notify } = useApp();
  const { guard, dialog } = useStepUp(team);
  const role = session?.principal.role ?? '';
  const allowed = canManageTeam(role);
  const projectId = session?.project.id ?? '';
  const list = useResource(allowed ? `team:${projectId}` : null, () => team.list());
  const [inviting, setInviting] = useState(false);
  const [changing, setChanging] = useState<TeamMember | null>(null);
  const [removing, setRemoving] = useState<TeamMember | null>(null);
  const [withdrawing, setWithdrawing] = useState<Invitation | null>(null);
  const remove = useAction(async (m: TeamMember) => {
    await guard(async () => {
      await team.remove(m.id);
    });
    setRemoving(null);
    notify('Removed');
    list.reload();
  });
  const withdraw = useAction(async (i: Invitation) => {
    await guard(async () => {
      await team.withdraw(i.id);
    });
    setWithdrawing(null);
    notify('Invitation withdrawn');
    list.reload();
  });

  if (session === null) return null;
  const projects = session.projects.filter((p) => p.principalId === session.principal.id);
  const names = (ids: readonly string[]) =>
    ids.map((id) => projects.find((p) => p.id === id)?.name ?? 'A project you cannot open');

  if (!allowed) {
    return (
      <div className="stack narrow">
        <section className="card" aria-labelledby="team-title">
          <h2 id="team-title" className="card-title">
            People in {session.principal.name}
          </h2>
          <p className="muted keys-locked">
            <Icon name="lock" size={16} />
            Only owners and admins manage people. Your role here: {roleLabel(role)}.
          </p>
        </section>
      </div>
    );
  }

  const data = list.data;
  return (
    <div className="stack narrow">
      <section className="card" aria-labelledby="team-title">
        <div className="card-head">
          <h2 id="team-title" className="card-title">
            People in {session.principal.name}
          </h2>
          <button
            type="button"
            className="btn btn-primary btn-small"
            disabled={data === undefined}
            onClick={() => {
              setInviting(true);
            }}
          >
            <Icon name="plus" size={16} />
            Invite someone
          </button>
        </div>
        {list.loading ? (
          <Skeleton lines={3} label="Loading the team" />
        ) : data === undefined ? (
          <ErrorNotice
            error={list.error ?? 'Not loaded.'}
            onRetry={list.reload}
            requestId={list.errorRequestId}
          />
        ) : (
          <ul className="key-list">
            {data.members.map((m) => (
              <MemberRow
                key={m.id}
                member={m}
                you={m.id === session.member.id}
                projectNames={names}
                canChange={reaches(role, m.role)}
                onChange={setChanging}
                onRemove={(x) => {
                  remove.clear();
                  setRemoving(x);
                }}
              />
            ))}
          </ul>
        )}
      </section>
      {data === undefined ? null : (
        <section className="card" aria-labelledby="invites-title">
          <h2 id="invites-title" className="card-title">
            Open invitations
          </h2>
          {data.invitations.length === 0 ? (
            <Empty text="No invitations waiting." />
          ) : (
            <ul className="key-list">
              {data.invitations.map((i) => (
                <InvitationRow
                  key={i.id}
                  invitation={i}
                  canWithdraw={reaches(role, i.role)}
                  onWithdraw={(x) => {
                    withdraw.clear();
                    setWithdrawing(x);
                  }}
                />
              ))}
            </ul>
          )}
        </section>
      )}
      <TeamPage />
      {inviting ? (
        <InviteDialog
          team={team}
          guard={guard}
          actorRole={role}
          projects={projects}
          current={session.project.id}
          onInvited={list.reload}
          onClose={() => {
            setInviting(false);
          }}
        />
      ) : null}
      {changing === null ? null : (
        <ChangeRoleDialog
          team={team}
          guard={guard}
          member={changing}
          actorRole={role}
          projects={projects}
          onChanged={() => {
            notify('Role changed');
            list.reload();
          }}
          onClose={() => {
            setChanging(null);
          }}
        />
      )}
      <ConfirmDialog
        open={removing !== null}
        title="Remove this person?"
        confirmLabel="Remove"
        danger
        busy={remove.busy}
        onConfirm={() => {
          if (removing !== null) void remove.run(removing);
        }}
        onCancel={() => {
          setRemoving(null);
        }}
      >
        <p>They lose access to every project here on their next click.</p>
        {remove.error === null ? null : <ErrorNotice error={remove.error} />}
      </ConfirmDialog>
      <ConfirmDialog
        open={withdrawing !== null}
        title="Withdraw this invitation?"
        confirmLabel="Withdraw"
        danger
        busy={withdraw.busy}
        onConfirm={() => {
          if (withdrawing !== null) void withdraw.run(withdrawing);
        }}
        onCancel={() => {
          setWithdrawing(null);
        }}
      >
        <p>The link stops working at once.</p>
        {withdraw.error === null ? null : <ErrorNotice error={withdraw.error} />}
      </ConfirmDialog>
      {dialog}
    </div>
  );
}
