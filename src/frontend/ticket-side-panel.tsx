import React, { useCallback, useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  Inline,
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
import { extractInputValue, invokeFn } from './forge-bridge-helpers';

interface CollisionCard {
  id: string;
  entityKey: string;
  sharedEntities: string[];
  verdict: string;
  direction: string;
  confidence: string;
  reason: string;
  suggestedOrder: string;
  selfKey: string;
  selfQuote: string;
  otherKey: string;
  otherSummary: string;
  otherQuote: string;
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

function IssueContextApp(): React.ReactElement {
  const [data, setData] = useState<IssueCollisionsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [linkModal, setLinkModal] = useState<{
    card: CollisionCard;
    linkTypeName: string;
  } | null>(null);
  const [dismissModal, setDismissModal] = useState<CollisionCard | null>(null);
  const [dismissReason, setDismissReason] = useState('');
  const [noteModal, setNoteModal] = useState<{
    card: CollisionCard;
    draft: string;
    warning: string;
  } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await invokeFn<IssueCollisionsResponse>('getIssueCollisions');
      setData(res);
    } catch {
      setActionMsg('Failed to load collision status.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleRescan = async () => {
    setBusy(true);
    setActionMsg(null);
    try {
      const res = await invokeFn<{ ok: boolean; message: string }>('rescanIssue');
      setActionMsg(res.message);
      await load();
    } finally {
      setBusy(false);
    }
  };

  const confirmLink = async () => {
    if (!linkModal) return;
    setBusy(true);
    try {
      const res = await invokeFn<{ ok: boolean; message: string }>('linkIssues', {
        collisionId: linkModal.card.id,
        linkTypeName: linkModal.linkTypeName,
      });
      setActionMsg(res.message);
      setLinkModal(null);
    } finally {
      setBusy(false);
    }
  };

  const confirmDismiss = async () => {
    if (!dismissModal || !dismissReason.trim()) return;
    setBusy(true);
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
      setBusy(false);
    }
  };

  const openNoteModal = async (card: CollisionCard) => {
    setBusy(true);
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
      setBusy(false);
    }
  };

  const confirmPostNote = async () => {
    if (!noteModal || !noteModal.draft.trim()) return;
    setBusy(true);
    try {
      const res = await invokeFn<{ ok: boolean; message: string }>('postNote', {
        collisionId: noteModal.card.id,
        noteText: noteModal.draft.trim(),
      });
      setActionMsg(res.message);
      if (res.ok) {
        setNoteModal(null);
      }
    } finally {
      setBusy(false);
    }
  };

  if (loading && !data) {
    return (
      <Box padding="space.100">
        <Inline space="space.100" alignBlock="center">
          <Spinner size="small" />
          <Text>Checking for collisions...</Text>
        </Inline>
      </Box>
    );
  }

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
              <Inline space="space.100" alignBlock="center" shouldWrap>
                <Lozenge appearance={verdictAppearance(card.verdict)}>
                  {verdictLabel(card.verdict)}
                </Lozenge>
                <Text>
                  <Strong>{card.entityKey}</Strong>
                </Text>
                <Text>({card.confidence} confidence)</Text>
              </Inline>

              {card.sharedEntities.length > 1 && (
                <Text>
                  <Strong>Other shared entities:</Strong>{' '}
                  {card.sharedEntities.filter((entity) => entity !== card.entityKey).join(', ')}
                </Text>
              )}

              <Stack space="space.050">
                <Text>
                  <Strong>{card.otherKey}:</Strong> {card.otherSummary}
                </Text>
                <Text>
                  <Strong>{card.selfKey} quote:</Strong> "{card.selfQuote}"
                </Text>
                <Text>
                  <Strong>{card.otherKey} quote:</Strong> "{card.otherQuote}"
                </Text>
                <Text>
                  <Strong>Why it matters:</Strong> {card.reason}
                </Text>
                {card.suggestedOrder && (
                  <Text>
                    <Strong>Suggested:</Strong> {card.suggestedOrder}
                  </Text>
                )}
              </Stack>

              <Inline space="space.075" shouldWrap>
                {card.verdict === 'ordering_dependency' && card.direction !== 'none' && (
                  <Button
                    appearance="primary"
                    isDisabled={busy}
                    onClick={() =>
                      setLinkModal({
                        card,
                        linkTypeName: data.linkTypes.dependency,
                      })
                    }
                  >
                    Link dependency
                  </Button>
                )}
                {card.verdict === 'duplicate_work' && (
                  <Button
                    isDisabled={busy}
                    onClick={() =>
                      setLinkModal({
                        card,
                        linkTypeName: data.linkTypes.duplicate,
                      })
                    }
                  >
                    Link duplicate
                  </Button>
                )}
                <Button
                  isDisabled={busy}
                  onClick={() => void openNoteModal(card)}
                >
                  Add note
                </Button>
                <Button
                  appearance="subtle"
                  isDisabled={busy}
                  onClick={() => setDismissModal(card)}
                >
                  Dismiss
                </Button>
              </Inline>
            </Stack>
          </Box>
        ))}

        <Inline>
          <Button isDisabled={busy} onClick={() => void handleRescan()}>
            Re-check ticket
          </Button>
        </Inline>
      </Stack>

      <ModalTransition>
        {linkModal && (
          <Modal onClose={() => setLinkModal(null)}>
            <ModalHeader>
              <ModalTitle>Confirm Jira link</ModalTitle>
            </ModalHeader>
            <ModalBody>
              <Text>
                Create a "{linkModal.linkTypeName}" link between{' '}
                {linkModal.card.selfKey} and {linkModal.card.otherKey}?
              </Text>
            </ModalBody>
            <ModalFooter>
              <Button appearance="subtle" onClick={() => setLinkModal(null)}>
                Cancel
              </Button>
              <Button
                appearance="primary"
                isDisabled={busy}
                onClick={() => void confirmLink()}
              >
                Confirm link
              </Button>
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
                  This hides the warning until either {dismissModal.selfKey} or{' '}
                  {dismissModal.otherKey} text changes.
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
                onClick={() => setDismissModal(null)}
              >
                Cancel
              </Button>
              <Button
                appearance="primary"
                isDisabled={busy || !dismissReason.trim()}
                onClick={() => void confirmDismiss()}
              >
                Dismiss
              </Button>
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
              <Button appearance="subtle" onClick={() => setNoteModal(null)}>
                Cancel
              </Button>
              <Button
                appearance="primary"
                isDisabled={busy || !noteModal.draft.trim()}
                onClick={() => void confirmPostNote()}
              >
                Post to both tickets
              </Button>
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
