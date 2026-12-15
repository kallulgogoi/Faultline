import React, { useCallback, useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  Heading,
  Inline,
  Label,
  Lozenge,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  ModalTransition,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Strong,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Text,
  Textfield,
} from '@forge/react';
import { extractInputValue, extractSelectValue, invokeFn } from './forge-bridge-helpers';

interface OverviewItem {
  id: string;
  issueAKey: string;
  issueBKey: string;
  entityKey: string;
  sharedEntities: string[];
  verdict: string;
  confidence: string;
  reason: string;
  suggestedOrder: string;
}

interface ScanJob {
  id: string;
  project_key: string;
  status: string;
  total_issues: number;
  processed_issues: number;
}

interface OverviewResponse {
  projectKey: string;
  isDemo: boolean;
  analyzerLabel: string;
  isAdmin: boolean;
  counts: {
    conflict: number;
    ordering_dependency: number;
    duplicate_work: number;
    benign_overlap: number;
  };
  latestScan: ScanJob | null;
  collisions: OverviewItem[];
}

interface LaneStep {
  step: number;
  tickets: string[];
}

interface SuggestedLanes {
  steps: LaneStep[];
  duplicateGroups: string[][];
  blockedPairs: Array<{ issueA: string; issueB: string; entityKey: string }>;
  blockedTickets: string[];
  cycles: string[];
  unconnected: string[];
  note: string;
}

interface SettingsResponse {
  ok: boolean;
  message?: string;
  settings?: {
    enabledProjects: string[];
    linkTypes: {
      dependency: string;
      duplicate: string;
      related: string;
    };
    dailyTokenBudget: number;
  };
  availableLinkTypes?: string[];
  latestScan?: ScanJob | null;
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

function ProjectPageApp(): React.ReactElement {
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [settingsData, setSettingsData] = useState<SettingsResponse | null>(
    null,
  );
  const [loading, setLoading] = useState(true);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [classFilter, setClassFilter] = useState('all');
  const [entityFilter, setEntityFilter] = useState('');

  const [projectsInput, setProjectsInput] = useState('');
  const [depLink, setDepLink] = useState('Blocks');
  const [dupLink, setDupLink] = useState('Duplicate');
  const [relLink, setRelLink] = useState('Relates');
  const [budgetInput, setBudgetInput] = useState('100000');
  const [confirmSampleModal, setConfirmSampleModal] = useState(false);
  const [lanesInput, setLanesInput] = useState('');
  const [lanesData, setLanesData] = useState<SuggestedLanes | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const ov = await invokeFn<OverviewResponse>('getProjectOverview');
      setOverview(ov);
      if (ov.isAdmin) {
        const st = await invokeFn<SettingsResponse>('getSettings');
        setSettingsData(st);
        if (st.ok && st.settings) {
          setProjectsInput(st.settings.enabledProjects.join(', '));
          setDepLink(st.settings.linkTypes.dependency);
          setDupLink(st.settings.linkTypes.duplicate);
          setRelLink(st.settings.linkTypes.related);
          setBudgetInput(String(st.settings.dailyTokenBudget));
        }
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleSaveSettings = async () => {
    const enabledProjects = projectsInput
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter((s) => s.length > 0);
    const res = await invokeFn<{ ok: boolean; message: string }>('saveSettings', {
      enabledProjects,
      linkTypes: {
        dependency: depLink,
        duplicate: dupLink,
        related: relLink,
      },
      dailyTokenBudget: Number(budgetInput),
    });
    setStatusMsg(res.message);
    await loadAll();
  };

  const handleStartScan = async () => {
    const res = await invokeFn<{ started: boolean; message: string }>(
      'startScan',
    );
    setStatusMsg(res.message);
    await loadAll();
  };

  const handleRefreshScan = async () => {
    const res = await invokeFn<{ ok: boolean; job: ScanJob | null }>(
      'getScanProgress',
    );
    if (res.ok && overview) {
      setOverview({ ...overview, latestScan: res.job });
    }
  };

  const handleLoadSamples = async () => {
    const res = await invokeFn<{ ok: boolean; message: string }>(
      'loadSampleData',
    );
    setStatusMsg(res.message);
    setConfirmSampleModal(false);
    await loadAll();
  };

  const handleComputeLanes = async () => {
    const res = await invokeFn<{ ok: boolean; lanes: SuggestedLanes }>(
      'getSuggestedLanes',
      { issueKeys: lanesInput },
    );
    if (res.ok) {
      setLanesData(res.lanes);
    }
  };

  if (loading && !overview) {
    return (
      <Box padding="space.200">
        <Inline space="space.100" alignBlock="center">
          <Spinner size="small" />
          <Text>Loading Faultline project overview...</Text>
        </Inline>
      </Box>
    );
  }

  const filteredCollisions = (overview?.collisions ?? []).filter((item) => {
    if (classFilter !== 'all' && item.verdict !== classFilter) {
      return false;
    }
    if (
      entityFilter.trim() &&
      !item.entityKey.toLowerCase().includes(entityFilter.trim().toLowerCase())
    ) {
      return false;
    }
    return true;
  });

  return (
    <Box padding="space.200">
      <Stack space="space.200">
        <Inline space="space.150" alignBlock="center" shouldWrap>
          <Heading as="h1">Faultline</Heading>
          {overview?.isDemo && (
            <Lozenge appearance="new">{overview.analyzerLabel}</Lozenge>
          )}
        </Inline>

        {statusMsg && (
          <SectionMessage appearance="information">
            <Text>{statusMsg}</Text>
          </SectionMessage>
        )}

        <Tabs id="faultline-project-tabs">
          <TabList>
            <Tab>Overview</Tab>
            <Tab>Collisions</Tab>
            <Tab>Lanes</Tab>
            {overview?.isAdmin && <Tab>Settings</Tab>}
          </TabList>

          <TabPanel>
            <Box paddingBlockStart="space.200">
              <Stack space="space.200">
                <Inline space="space.150" shouldWrap>
                  <Box padding="space.150" backgroundColor="color.background.neutral">
                    <Stack space="space.050">
                      <Lozenge appearance="removed">Conflicts</Lozenge>
                      <Heading as="h2">{overview?.counts.conflict ?? 0}</Heading>
                    </Stack>
                  </Box>
                  <Box padding="space.150" backgroundColor="color.background.neutral">
                    <Stack space="space.050">
                      <Lozenge appearance="moved">Ordering dependencies</Lozenge>
                      <Heading as="h2">
                        {overview?.counts.ordering_dependency ?? 0}
                      </Heading>
                    </Stack>
                  </Box>
                  <Box padding="space.150" backgroundColor="color.background.neutral">
                    <Stack space="space.050">
                      <Lozenge appearance="inprogress">Duplicate work</Lozenge>
                      <Heading as="h2">
                        {overview?.counts.duplicate_work ?? 0}
                      </Heading>
                    </Stack>
                  </Box>
                </Inline>

                <Box padding="space.150" backgroundColor="color.background.neutral">
                  {overview?.latestScan ? (
                    <Text>
                      <Strong>Last scan ({overview.latestScan.project_key}):</Strong>{' '}
                      {overview.latestScan.status} ({overview.latestScan.processed_issues}{' '}
                      queued)
                    </Text>
                  ) : (
                    <Text>No backlog scan run yet.</Text>
                  )}
                </Box>
              </Stack>
            </Box>
          </TabPanel>

          <TabPanel>
            <Box paddingBlockStart="space.200">
              <Stack space="space.150">
                <Inline space="space.150" alignBlock="center" shouldWrap>
                  <Select
                    inputId="class-filter"
                    value={{ label: classFilter, value: classFilter }}
                    options={[
                      { label: 'All classes', value: 'all' },
                      { label: 'Conflict', value: 'conflict' },
                      {
                        label: 'Ordering dependency',
                        value: 'ordering_dependency',
                      },
                      { label: 'Duplicate work', value: 'duplicate_work' },
                    ]}
                    onChange={(opt: unknown) =>
                      setClassFilter(extractSelectValue(opt, 'all'))
                    }
                  />
                  <Textfield
                    name="entityFilter"
                    placeholder="Filter by entity..."
                    value={entityFilter}
                    onChange={(e: unknown) => setEntityFilter(extractInputValue(e))}
                  />
                </Inline>

                {filteredCollisions.length === 0 ? (
                  <Box padding="space.150" backgroundColor="color.background.neutral">
                    <Text>No visible collisions match the current filters.</Text>
                  </Box>
                ) : (
                  filteredCollisions.map((item) => (
                    <Box
                      key={item.id}
                      padding="space.150"
                      backgroundColor="color.background.neutral"
                    >
                      <Stack space="space.075">
                        <Inline space="space.100" alignBlock="center" shouldWrap>
                          <Lozenge appearance={verdictAppearance(item.verdict)}>
                            {verdictLabel(item.verdict)}
                          </Lozenge>
                          <Text>
                            <Strong>
                              {item.issueAKey} ↔ {item.issueBKey}
                            </Strong>
                          </Text>
                          <Text>
                            on <Strong>{item.entityKey}</Strong> ({item.confidence}{' '}
                            confidence)
                          </Text>
                          {item.sharedEntities.length > 1 && (
                            <Text>Also affects: {item.sharedEntities.filter((entity) => entity !== item.entityKey).join(', ')}</Text>
                          )}
                        </Inline>
                        <Text>{item.reason}</Text>
                        {item.suggestedOrder && (
                          <Text>
                            <Strong>Suggested:</Strong> {item.suggestedOrder}
                          </Text>
                        )}
                      </Stack>
                    </Box>
                  ))
                )}
              </Stack>
            </Box>
          </TabPanel>

          <TabPanel>
            <Box paddingBlockStart="space.200">
              <Stack space="space.150">
                <Inline space="space.100" alignBlock="center" shouldWrap>
                  <Textfield
                    name="lanesInput"
                    placeholder="Optional ticket keys (e.g. KAN-5, KAN-6)"
                    value={lanesInput}
                    onChange={(e: unknown) => setLanesInput(extractInputValue(e))}
                  />
                  <Button
                    appearance="primary"
                    onClick={() => void handleComputeLanes()}
                  >
                    Suggest lanes
                  </Button>
                </Inline>

                {lanesData && (
                  <Stack space="space.100">
                    <SectionMessage appearance="information">
                      <Text>{lanesData.note}</Text>
                    </SectionMessage>
                    {lanesData.steps.map((s) => (
                      <Box
                        key={s.step}
                        padding="space.150"
                        backgroundColor="color.background.neutral"
                      >
                        <Inline space="space.100" alignBlock="center" shouldWrap>
                          <Lozenge appearance="inprogress">Step {s.step}</Lozenge>
                          <Text>{s.tickets.join(', ')}</Text>
                        </Inline>
                      </Box>
                    ))}
                    {lanesData.duplicateGroups.length > 0 && (
                      <Box padding="space.150" backgroundColor="color.background.neutral">
                        <Text>
                          <Strong>Duplicate groups (consolidate):</Strong>{' '}
                          {lanesData.duplicateGroups
                            .map((g) => g.join(' = '))
                            .join(' | ')}
                        </Text>
                      </Box>
                    )}
                    {lanesData.blockedPairs.length > 0 && (
                      <SectionMessage appearance="warning">
                        <Text>
                          <Strong>Blocked relationships — do not schedule yet:</Strong>{' '}
                          {lanesData.blockedPairs
                            .map((pair) => `${pair.issueA} ↔ ${pair.issueB} (${pair.entityKey})`)
                            .join('; ')}
                        </Text>
                      </SectionMessage>
                    )}
                    {lanesData.cycles.length > 0 && (
                      <SectionMessage appearance="warning">
                        <Text>
                          Circular dependencies require manual resolution:{' '}
                          {lanesData.cycles.join(', ')}
                        </Text>
                      </SectionMessage>
                    )}
                    {lanesData.blockedTickets.length > 0 && (
                      <Text>Not scheduled: {lanesData.blockedTickets.join(', ')}</Text>
                    )}
                  </Stack>
                )}
              </Stack>
            </Box>
          </TabPanel>

          {overview?.isAdmin && (
            <TabPanel>
              <Box paddingBlockStart="space.200">
                <Stack space="space.150">
                  <Stack space="space.050">
                    <Label labelFor="enabled-projects">
                      Enabled project keys (comma-separated)
                    </Label>
                    <Textfield
                      id="enabled-projects"
                      name="enabledProjects"
                      value={projectsInput}
                      onChange={(e: unknown) => setProjectsInput(extractInputValue(e))}
                    />
                  </Stack>

                  <Stack space="space.050">
                    <Label labelFor="dep-link">Dependency link type</Label>
                    <Textfield
                      id="dep-link"
                      name="depLink"
                      value={depLink}
                      onChange={(e: unknown) => setDepLink(extractInputValue(e))}
                    />
                  </Stack>

                  <Stack space="space.050">
                    <Label labelFor="dup-link">Duplicate link type</Label>
                    <Textfield
                      id="dup-link"
                      name="dupLink"
                      value={dupLink}
                      onChange={(e: unknown) => setDupLink(extractInputValue(e))}
                    />
                  </Stack>

                  <Stack space="space.050">
                    <Label labelFor="rel-link">Related link type</Label>
                    <Textfield
                      id="rel-link"
                      name="relLink"
                      value={relLink}
                      onChange={(e: unknown) => setRelLink(extractInputValue(e))}
                    />
                  </Stack>

                  <Stack space="space.050">
                    <Label labelFor="daily-budget">Daily AI token budget</Label>
                    <Textfield
                      id="daily-budget"
                      name="dailyBudget"
                      value={budgetInput}
                      onChange={(e: unknown) => setBudgetInput(extractInputValue(e))}
                    />
                  </Stack>

                  <Inline space="space.100" shouldWrap>
                    <Button
                      appearance="primary"
                      onClick={() => void handleSaveSettings()}
                    >
                      Save settings
                    </Button>
                    <Button onClick={() => void handleStartScan()}>
                      Scan backlog
                    </Button>
                    <Button onClick={() => void handleRefreshScan()}>
                      Refresh scan progress
                    </Button>
                    <Button onClick={() => setConfirmSampleModal(true)}>
                      Load sample tickets
                    </Button>
                  </Inline>

                  {settingsData?.availableLinkTypes && (
                    <Box padding="space.150" backgroundColor="color.background.neutral">
                      <Text>
                        <Strong>Available Jira link types:</Strong>{' '}
                        {settingsData.availableLinkTypes.join(', ')}
                      </Text>
                    </Box>
                  )}
                </Stack>
              </Box>
            </TabPanel>
          )}
        </Tabs>
      </Stack>

      <ModalTransition>
        {confirmSampleModal && (
          <Modal onClose={() => setConfirmSampleModal(false)}>
            <ModalHeader>
              <ModalTitle>Load sample tickets</ModalTitle>
            </ModalHeader>
            <ModalBody>
              <Text>
                Create 4 sample tickets in {overview?.projectKey} (conflict,
                ordering dependency, and harmless pairs) and queue them for
                analysis?
              </Text>
            </ModalBody>
            <ModalFooter>
              <Button
                appearance="subtle"
                onClick={() => setConfirmSampleModal(false)}
              >
                Cancel
              </Button>
              <Button
                appearance="primary"
                onClick={() => void handleLoadSamples()}
              >
                Create sample tickets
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
    <ProjectPageApp />
  </React.StrictMode>,
);
