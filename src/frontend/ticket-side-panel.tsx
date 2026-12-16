import React, { useCallback, useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  Inline,
  LoadingButton,
  Lozenge,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  ModalTransition,
  SectionMessage,
  Spinner,
  Stack,
  Strong,
  Text,
  TextArea,
  Textfield,
} from '@forge/react';
import { view } from '@forge/bridge';
import { extractInputValue, invokeFn } from './forge-bridge-helpers';
import { ExpandableText } from './expandable-text';

interface CollisionCard {
  id: string;
  entityKey: string;
  verdict: string;
  direction: string;
  firstKey: string;
  secondKey: string;
  confidence: string;
  reason: string;
  suggestedOrder: string;
  selfKey: string;
  selfQuote: string;
  otherKey: string;
  otherSummary: string;
  otherQuote: string;
  linkedType: string | null;
  notePosted: boolean;
  updatedAt: number;
}

interface IssueCollisionsResponse {
  state: 'waiting' | 'collisions' | 'clean' | 'vague' | 'error';
  badgeLabel: string;
  message: string;
  isDemo: boolean;
  analyzerLabel: string;
  lastCheckedAt: number | null;
  cards: CollisionCard[];
  linkTypes: {
    dependency: string;
    duplicate: string;
    related: string;
  };
}

function verdictAppearance(
  verdict: string,
): 'removed' | 'moved' | 'inprogress' | 'default' {
  switch (verdict) {
    case 'conflict':
      return 'removed';
    case 'ordering_dependency':
      return 'moved';
    case 'duplicate_work':
      return 'inprogress';
    default:
      return 'default';
  }
}

function verdictLabel(verdict: string): string {
  switch (verdict) {
    case 'conflict':
      return 'Conflict';
    case 'ordering_dependency':
      return 'Ordering dependency';
    case 'duplicate_work':
      return 'Duplicate work';
    default:
      return 'Benign overlap';
  }
}

type RecommendedAction = 'dependency' | 'duplicate' | 'note' | 'dismiss';

function getRecommendedAction(verdict: string): {
  action: RecommendedAction;
  label: string;
} {
  switch (verdict) {
    case 'ordering_dependency':
      return { action: 'dependency', label: 'Suggested: Link dependency' };
    case 'duplicate_work':
      return { action: 'duplicate', label: 'Suggested: Link duplicate' };
    case 'conflict':
      return { action: 'note', label: 'Suggested: Add note & align' };
    default:
      return { action: 'dismiss', label: 'Suggested: Dismiss (harmless)' };
  }
}

function IssueContextApp(): React.ReactElement {
  const [data, setData] = useState<IssueCollisionsResponse | null>(null);
  const [initialLoading, setInitialLoading] = useState(true);
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const [linkModal, setLinkModal] = useState<{
    card: CollisionCard;
    linkTypeName: string;
    reverseDirection: boolean;
  } | null>(null);
  const [dismissModal, setDismissModal] = useState<CollisionCard | null>(null);
  const [dismissReason, setDismissReason] = useState('');
  const [noteModal, setNoteModal] = useState<{
    card: CollisionCard;
    draft: string;
    warning: string;
  } | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await invokeFn<IssueCollisionsResponse>('getIssueCollisions');
      setData(res);
    } catch {
      setActionMsg('Failed to load collision status.');
    } finally {
      setInitialLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!actionMsg) {
      return;
    }
    const timer = setTimeout(() => setActionMsg(null), 4500);
    return () => clearTimeout(timer);
  }, [actionMsg]);

  const handleRescan = async () => {
    setBusyAction('rescan');
    setActionMsg(null);
    try {
      const res = await invokeFn<{ ok: boolean; message: string }>('rescanIssue');
      setActionMsg(res.message);
      await load();
    } finally {
      setBusyAction(null);
    }
  };

  const confirmLink = async () => {
    if (!linkModal) return;
    setBusyAction('link');
    try {
      const res = await invokeFn<{ ok: boolean; message: string }>('linkIssues', {
        collisionId: linkModal.card.id,
        linkTypeName: linkModal.linkTypeName,
        reverseDirection: linkModal.reverseDirection,
      });
      setActionMsg(res.message);
      setLinkModal(null);
      if (res.ok) {
        await load();
        try {
          await view.refresh();
        } catch {
          // Ignore if view.refresh is unavailable in this host context.
        }
      }
    } finally {
      setBusyAction(null);
    }
  };

  const confirmDismiss = async () => {
    if (!dismissModal || !dismissReason.trim()) return;
    setBusyAction('dismiss');
    try {
      const res = await invokeFn<{ ok: boolean; message: string }>(
        'dismissCollision',
        {
          collisionId: dismissModal.id,
          reason: dismissReason.trim(),
        },
      );
      setActionMsg(res.message);
      setDismissModal(null);
      setDismissReason('');
      await load();
    } finally {
      setBusyAction(null);
    }
  };

  const openNoteModal = async (card: CollisionCard) => {
    setBusyAction(`note-preview-${card.id}`);
    setActionMsg(null);
    try {
      const res = await invokeFn<
        | { ok: true; data: { draft: string; warning: string } }
        | { ok: false; message: string }
      >('previewNote', { collisionId: card.id });
      if (res.ok) {
        setNoteModal({
          card,
          draft: res.data.draft,
          warning: res.data.warning,
        });
      } else {
        setActionMsg(res.message);
      }
    } finally {
      setBusyAction(null);
    }
  };

  const confirmPostNote = async () => {
    if (!noteModal || !noteModal.draft.trim()) return;
    setBusyAction('note-post');
    try {
      const res = await invokeFn<{ ok: boolean; message: string }>('postNote', {
        collisionId: noteModal.card.id,
        noteText: noteModal.draft.trim(),
      });
      setActionMsg(res.message);
      if (res.ok) {
        setNoteModal(null);
        await load();
        try {
          await view.refresh();
        } catch {
          // Ignore if view.refresh is unavailable in this host context.
        }
      }
    } finally {
      setBusyAction(null);
    }
  };

  if (initialLoading && !data) {
    return (
      <Box padding="space.100">
        <Inline space="space.100" alignBlock="center">
          <Spinner size="small" />
          <Text>Checking for collisions...</Text>
        </Inline>
      </Box>
    );
  }

  const isBusy = busyAction !== null;

  return (
    <Box paddingBlock="space.050">
      <Stack space="space.150">
        {data?.isDemo && (
          <Inline shouldWrap>
            <Lozenge appearance="new">{data.analyzerLabel}</Lozenge>
          </Inline>
        )}

        {data && data.badgeLabel && (
          <Inline space="space.100" alignBlock="center" shouldWrap>
            <Lozenge
              appearance={
                data.state === 'collisions'
                  ? 'removed'
                  : data.state === 'vague'
                    ? 'moved'
                    : 'inprogress'
              }
            >
              {data.badgeLabel}
            </Lozenge>
            <Text>{data.message}</Text>
          </Inline>
        )}

        {data && !data.badgeLabel && (
          <Stack space="space.050">
            <Text>{data.message}</Text>
            {data.lastCheckedAt && (
              <Text>
                Last checked: {new Date(data.lastCheckedAt).toLocaleString()}
              </Text>
            )}
          </Stack>
        )}

        {actionMsg && (
          <SectionMessage appearance="information">
            <Text>{actionMsg}</Text>
          </SectionMessage>
        )}

        {data?.cards.map((card) => (
          <Box
            key={card.id}
            padding="space.150"
            backgroundColor="color.background.neutral"
          >
            <Stack space="space.100">
              <Inline space="space.075" alignBlock="center" shouldWrap>
                <Lozenge appearance={verdictAppearance(card.verdict)} isBold>
                  {verdictLabel(card.verdict)}
                </Lozenge>
                {card.linkedType && (
                  <Lozenge appearance="success" isBold>
                    Linked ({card.linkedType})
                  </Lozenge>
                )}
                {card.notePosted && (
                  <Lozenge appearance="inprogress" isBold>
                    Note posted
                  </Lozenge>
                )}
              </Inline>

              <Box
                padding="space.075"
                backgroundColor="color.background.information"
              >
                <Inline space="space.075" alignBlock="center" shouldWrap>
                  <Lozenge appearance="new" isBold>
                    Recommended
                  </Lozenge>
                  <Text>
                    <Strong>{getRecommendedAction(card.verdict).label}</Strong>
                  </Text>
                </Inline>
              </Box>

              <Text>
                <Strong>{card.entityKey}</Strong> ({card.confidence} confidence)
              </Text>
              {card.direction !== 'none' && (
                <Text>
                  <Strong>Order:</Strong> {card.firstKey} blocks {card.secondKey}
                </Text>
              )}

              <Stack space="space.050">
                <ExpandableText
                  label={`${card.otherKey}:`}
                  text={card.otherSummary}
                  maxLength={100}
                />
                <ExpandableText
                  label={`${card.selfKey} quote:`}
                  text={`"${card.selfQuote}"`}
                  maxLength={110}
                />
                <ExpandableText
                  label={`${card.otherKey} quote:`}
                  text={`"${card.otherQuote}"`}
                  maxLength={110}
                />
                <ExpandableText
                  label="Why it matters:"
                  text={card.reason}
                  maxLength={140}
                />
                {card.suggestedOrder && (
                  <ExpandableText
                    label="Suggested:"
                    text={card.suggestedOrder}
                    maxLength={120}
                  />
                )}
              </Stack>

              <Inline space="space.075" shouldWrap>
                {(() => {
                  const linkedLower = card.linkedType?.toLowerCase() ?? '';
                  const depLinked =
                    linkedLower === data.linkTypes.dependency.toLowerCase();
                  const dupLinked =
                    linkedLower === data.linkTypes.duplicate.toLowerCase();
                  const recommended = getRecommendedAction(card.verdict).action;
                  return (
                    <>
                      <Button
                        appearance={
                          recommended === 'dependency' && !depLinked
                            ? 'primary'
                            : 'default'
                        }
                        isDisabled={isBusy || depLinked}
                        onClick={() =>
                          setLinkModal({
                            card,
                            linkTypeName: data.linkTypes.dependency,
                            reverseDirection: false,
                          })
                        }
                      >
                        {depLinked ? 'Dependency linked' : 'Link dependency'}
                      </Button>
                      <Button
                        appearance={
                          recommended === 'duplicate' && !dupLinked
                            ? 'primary'
                            : 'default'
                        }
                        isDisabled={isBusy || dupLinked}
                        onClick={() =>
                          setLinkModal({
                            card,
                            linkTypeName: data.linkTypes.duplicate,
                            reverseDirection: false,
                          })
                        }
                      >
                        {dupLinked ? 'Duplicate linked' : 'Link duplicate'}
                      </Button>
                      <LoadingButton
                        appearance={
                          recommended === 'note' && !card.notePosted
                            ? 'primary'
                            : 'default'
                        }
                        isLoading={busyAction === `note-preview-${card.id}`}
                        isDisabled={
                          card.notePosted ||
                          (isBusy && busyAction !== `note-preview-${card.id}`)
                        }
                        onClick={() => void openNoteModal(card)}
                      >
                        {card.notePosted ? 'Note posted' : 'Add note'}
                      </LoadingButton>
                      <Button
                        appearance={
                          recommended === 'dismiss' ? 'primary' : 'subtle'
                        }
                        isDisabled={isBusy}
                        onClick={() => setDismissModal(card)}
                      >
                        Dismiss
                      </Button>
                    </>
                  );
                })()}
              </Inline>
            </Stack>
          </Box>
        ))}

        <Inline>
          <LoadingButton
            isLoading={busyAction === 'rescan'}
            isDisabled={isBusy && busyAction !== 'rescan'}
            onClick={() => void handleRescan()}
          >
            Re-check ticket
          </LoadingButton>
        </Inline>
      </Stack>

      <ModalTransition>
        {linkModal && (
          <Modal onClose={() => setLinkModal(null)}>
            <ModalHeader>
              <ModalTitle>Confirm Jira link</ModalTitle>
            </ModalHeader>
            <ModalBody>
              {(() => {
                const blocker = linkModal.reverseDirection
                  ? linkModal.card.secondKey
                  : linkModal.card.firstKey;
                const blocked = linkModal.reverseDirection
                  ? linkModal.card.firstKey
                  : linkModal.card.secondKey;
                const isDep =
                  linkModal.linkTypeName.toLowerCase() ===
                  data?.linkTypes.dependency.toLowerCase();
                return (
                  <Stack space="space.100">
                    <Text>
                      {isDep ? (
                        <>
                          <Strong>{blocker}</Strong> will block{' '}
                          <Strong>{blocked}</Strong> (link type:{' '}
                          {linkModal.linkTypeName}).
                        </>
                      ) : (
                        <>
                          Create a <Strong>{linkModal.linkTypeName}</Strong>{' '}
                          link between <Strong>{blocker}</Strong> and{' '}
                          <Strong>{blocked}</Strong>.
                        </>
                      )}
                    </Text>
                    <Text>
                      <Strong>Why:</Strong> {linkModal.card.reason}
                    </Text>
                    {isDep && (
                      <Inline>
                        <Button
                          appearance="subtle"
                          isDisabled={busyAction === 'link'}
                          onClick={() =>
                            setLinkModal({
                              ...linkModal,
                              reverseDirection: !linkModal.reverseDirection,
                            })
                          }
                        >
                          Swap ({blocked} blocks {blocker})
                        </Button>
                      </Inline>
                    )}
                  </Stack>
                );
              })()}
            </ModalBody>
            <ModalFooter>
              <Button
                appearance="subtle"
                isDisabled={busyAction === 'link'}
                onClick={() => setLinkModal(null)}
              >
                Cancel
              </Button>
              <LoadingButton
                appearance="primary"
                isLoading={busyAction === 'link'}
                onClick={() => void confirmLink()}
              >
                Confirm link
              </LoadingButton>
            </ModalFooter>
          </Modal>
        )}

        {dismissModal && (
          <Modal onClose={() => setDismissModal(null)}>
            <ModalHeader>
              <ModalTitle>Dismiss collision</ModalTitle>
            </ModalHeader>
            <ModalBody>
              <Stack space="space.100">
                <Text>
                  This hides the warning from the ticket sidebar until either{' '}
                  {dismissModal.selfKey} or {dismissModal.otherKey} text changes.
                  It remains visible in Project Overview under Dismissed.
                </Text>
                <Textfield
                  name="dismissReason"
                  placeholder="Reason for dismissing"
                  value={dismissReason}
                  onChange={(e: unknown) => setDismissReason(extractInputValue(e))}
                />
              </Stack>
            </ModalBody>
            <ModalFooter>
              <Button
                appearance="subtle"
                isDisabled={busyAction === 'dismiss'}
                onClick={() => setDismissModal(null)}
              >
                Cancel
              </Button>
              <LoadingButton
                appearance="primary"
                isLoading={busyAction === 'dismiss'}
                isDisabled={!dismissReason.trim()}
                onClick={() => void confirmDismiss()}
              >
                Dismiss
              </LoadingButton>
            </ModalFooter>
          </Modal>
        )}

        {noteModal && (
          <Modal onClose={() => setNoteModal(null)}>
            <ModalHeader>
              <ModalTitle>Preview note</ModalTitle>
            </ModalHeader>
            <ModalBody>
              <Stack space="space.100">
                <SectionMessage appearance="warning">
                  <Text>{noteModal.warning}</Text>
                </SectionMessage>
                <TextArea
                  name="noteDraft"
                  value={noteModal.draft}
                  onChange={(e: unknown) =>
                    setNoteModal({ ...noteModal, draft: extractInputValue(e) })
                  }
                />
              </Stack>
            </ModalBody>
            <ModalFooter>
              <Button
                appearance="subtle"
                isDisabled={busyAction === 'note-post'}
                onClick={() => setNoteModal(null)}
              >
                Cancel
              </Button>
              <LoadingButton
                appearance="primary"
                isLoading={busyAction === 'note-post'}
                isDisabled={!noteModal.draft.trim()}
                onClick={() => void confirmPostNote()}
              >
                Post to both tickets
              </LoadingButton>
            </ModalFooter>
          </Modal>
        )}
      </ModalTransition>
    </Box>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <IssueContextApp />
  </React.StrictMode>,
);
