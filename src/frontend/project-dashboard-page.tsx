import React, { useCallback, useEffect, useState } from "react";
import ForgeReconciler, {
  Box,
  Button,
  ErrorMessage,
  Heading,
  HelperMessage,
  Inline,
  Label,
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
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Text,
  Textfield,
} from "@forge/react";
import { extractInputValue, invokeFn } from "./forge-bridge-helpers";
import { ExpandableText } from "./expandable-text";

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
  linkedType: string | null;
  notePosted: boolean;
}

interface DismissedItem {
  id: string;
  issueAKey: string;
  issueBKey: string;
  entityKey: string;
  verdict: string;
  dismissReason: string;
}

interface ScanJob {
  id: string;
  project_key: string;
  status: string;
  total_issues: number;
  processed_issues: number;
  updated_at?: number;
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
    dismissed?: number;
  };
  latestScan: ScanJob | null;
  collisions: OverviewItem[];
  dismissedCollisions?: DismissedItem[];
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
  accessibleProjects?: Array<{ key: string; name: string }>;
  latestScan?: ScanJob | null;
}

const CLASS_FILTER_OPTIONS = [
  { label: "All classes", value: "all" },
  { label: "Conflict", value: "conflict" },
  { label: "Ordering dependency", value: "ordering_dependency" },
  { label: "Duplicate work", value: "duplicate_work" },
] as const;

function verdictAppearance(
  verdict: string,
): "removed" | "moved" | "inprogress" | "default" {
  switch (verdict) {
    case "conflict":
      return "removed";
    case "ordering_dependency":
      return "moved";
    case "duplicate_work":
      return "inprogress";
    default:
      return "default";
  }
}

function verdictLabel(verdict: string): string {
  switch (verdict) {
    case "conflict":
      return "Conflict";
    case "ordering_dependency":
      return "Ordering dependency";
    case "duplicate_work":
      return "Duplicate work";
    default:
      return "Benign overlap";
  }
}

function ProjectPageApp(): React.ReactElement {
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [settingsData, setSettingsData] = useState<SettingsResponse | null>(
    null,
  );
  const [initialLoading, setInitialLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [classFilter, setClassFilter] = useState("all");
  const [entityFilter, setEntityFilter] = useState("");

  const [projectsInput, setProjectsInput] = useState("");
  const [depLink, setDepLink] = useState("Blocks");
  const [dupLink, setDupLink] = useState("Duplicate");
  const [relLink, setRelLink] = useState("Relates");
  const [budgetInput, setBudgetInput] = useState("100000");
  const [confirmSampleModal, setConfirmSampleModal] = useState(false);
  const [lanesInput, setLanesInput] = useState("");
  const [lanesData, setLanesData] = useState<{
    lanes: SuggestedLanes;
    plannedKeys: string[];
    ignoredTokens: string[];
    missingKeys: string[];
  } | null>(null);
  const [lanesError, setLanesError] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    try {
      const ov = await invokeFn<OverviewResponse>("getProjectOverview");
      setOverview(ov);
      if (ov.isAdmin) {
        const st = await invokeFn<SettingsResponse>("getSettings");
        setSettingsData(st);
        if (st.ok && st.settings) {
          setProjectsInput(st.settings.enabledProjects.join(", "));
          setDepLink(st.settings.linkTypes.dependency);
          setDupLink(st.settings.linkTypes.duplicate);
          setRelLink(st.settings.linkTypes.related);
          setBudgetInput(String(st.settings.dailyTokenBudget));
        }
      }
    } finally {
      setInitialLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (!statusMsg) {
      return;
    }
    const timer = setTimeout(() => setStatusMsg(null), 4500);
    return () => clearTimeout(timer);
  }, [statusMsg]);

  useEffect(() => {
    if (overview?.latestScan?.status !== "running") {
      return;
    }
    const timer = setTimeout(() => {
      void (async () => {
        const res = await invokeFn<{ ok: boolean; job: ScanJob | null }>(
          "getScanProgress",
        );
        if (res.ok) {
          if (res.job && res.job.status !== "running") {
            await loadAll();
          } else {
            setOverview((prev) =>
              prev ? { ...prev, latestScan: res.job } : prev,
            );
          }
        }
      })();
    }, 2000);
    return () => clearTimeout(timer);
  }, [overview?.latestScan?.status, overview?.latestScan?.updated_at, loadAll]);

  const handleSaveSettings = async () => {
    setBusyAction("save-settings");
    setStatusMsg(null);
    try {
      const enabledProjects = projectsInput
        .split(",")
        .map((s) => s.trim().toUpperCase())
        .filter((s) => s.length > 0);
      const res = await invokeFn<{ ok: boolean; message: string }>(
        "saveSettings",
        {
          enabledProjects,
          linkTypes: {
            dependency: depLink,
            duplicate: dupLink,
            related: relLink,
          },
          dailyTokenBudget: Number(budgetInput),
        },
      );
      setStatusMsg(res.message);
      await loadAll();
    } finally {
      setBusyAction(null);
    }
  };

  const handleStartScan = async () => {
    setBusyAction("start-scan");
    setStatusMsg(null);
    try {
      const res = await invokeFn<{ started: boolean; message: string }>(
        "startScan",
      );
      setStatusMsg(res.message);
      await loadAll();
    } finally {
      setBusyAction(null);
    }
  };

  const handleRefreshScan = async () => {
    setBusyAction("refresh-scan");
    try {
      const res = await invokeFn<{ ok: boolean; job: ScanJob | null }>(
        "getScanProgress",
      );
      if (res.ok && overview) {
        setOverview({ ...overview, latestScan: res.job });
      }
      await loadAll();
    } finally {
      setBusyAction(null);
    }
  };

  const handleLoadSamples = async () => {
    setBusyAction("load-samples");
    setStatusMsg(null);
    try {
      const res = await invokeFn<{ ok: boolean; message: string }>(
        "loadSampleData",
      );
      setStatusMsg(res.message);
      setConfirmSampleModal(false);
      await loadAll();
    } finally {
      setBusyAction(null);
    }
  };

  const handleComputeLanes = async () => {
    setBusyAction("lanes");
    setLanesError(null);
    try {
      const res = await invokeFn<{
        ok: boolean;
        message?: string;
        lanes?: SuggestedLanes;
        plannedKeys?: string[];
        ignoredTokens?: string[];
        missingKeys?: string[];
      }>("getSuggestedLanes", { issueKeys: lanesInput });
      if (res.ok && res.lanes) {
        setLanesData({
          lanes: res.lanes,
          plannedKeys: res.plannedKeys ?? [],
          ignoredTokens: res.ignoredTokens ?? [],
          missingKeys: res.missingKeys ?? [],
        });
      } else {
        setLanesData(null);
        setLanesError(res.message ?? "Could not compute lanes.");
      }
    } finally {
      setBusyAction(null);
    }
  };

  if (initialLoading && !overview) {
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
    if (classFilter !== "all" && item.verdict !== classFilter) {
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

  const dismissedList = overview?.dismissedCollisions ?? [];
  const isBusy = busyAction !== null;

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
                  <Box
                    padding="space.150"
                    backgroundColor="color.background.neutral"
                  >
                    <Stack space="space.050">
                      <Lozenge appearance="removed">Conflicts</Lozenge>
                      <Heading as="h2">
                        {overview?.counts.conflict ?? 0}
                      </Heading>
                    </Stack>
                  </Box>
                  <Box
                    padding="space.150"
                    backgroundColor="color.background.neutral"
                  >
                    <Stack space="space.050">
                      <Lozenge appearance="moved">
                        Ordering dependencies
                      </Lozenge>
                      <Heading as="h2">
                        {overview?.counts.ordering_dependency ?? 0}
                      </Heading>
                    </Stack>
                  </Box>
                  <Box
                    padding="space.150"
                    backgroundColor="color.background.neutral"
                  >
                    <Stack space="space.050">
                      <Lozenge appearance="inprogress">Duplicate work</Lozenge>
                      <Heading as="h2">
                        {overview?.counts.duplicate_work ?? 0}
                      </Heading>
                    </Stack>
                  </Box>
                  <Box
                    padding="space.150"
                    backgroundColor="color.background.neutral"
                  >
                    <Stack space="space.050">
                      <Lozenge appearance="default">Dismissed</Lozenge>
                      <Heading as="h2">
                        {overview?.counts.dismissed ?? 0}
                      </Heading>
                    </Stack>
                  </Box>
                </Inline>

                <Box
                  padding="space.150"
                  backgroundColor="color.background.neutral"
                >
                  {overview?.latestScan ? (
                    <Text>
                      <Strong>
                        Last scan ({overview.latestScan.project_key}):
                      </Strong>{" "}
                      {overview.latestScan.status} (
                      {overview.latestScan.processed_issues} queued)
                    </Text>
                  ) : (
                    <Text>No backlog scan run yet.</Text>
                  )}
                </Box>

                {dismissedList.length > 0 && (
                  <Stack space="space.100">
                    <Heading as="h3">Dismissed collisions</Heading>
                    {dismissedList.map((item) => (
                      <Box
                        key={item.id}
                        padding="space.150"
                        backgroundColor="color.background.neutral"
                      >
                        <Stack space="space.050">
                          <Inline
                            space="space.100"
                            alignBlock="center"
                            shouldWrap
                          >
                            <Lozenge appearance="default">Dismissed</Lozenge>
                            <Lozenge
                              appearance={verdictAppearance(item.verdict)}
                            >
                              {verdictLabel(item.verdict)}
                            </Lozenge>
                            <Text>
                              <Strong>
                                {item.issueAKey} ↔ {item.issueBKey}
                              </Strong>{" "}
                              on {item.entityKey}
                            </Text>
                          </Inline>
                          <ExpandableText
                            label="Reason:"
                            text={item.dismissReason || "No reason provided"}
                            maxLength={160}
                          />
                        </Stack>
                      </Box>
                    ))}
                  </Stack>
                )}
              </Stack>
            </Box>
          </TabPanel>

          <TabPanel>
            <Box paddingBlockStart="space.200">
              <Stack space="space.150">
                <Stack space="space.100">
                  <Inline space="space.075" alignBlock="center" shouldWrap>
                    {CLASS_FILTER_OPTIONS.map((opt) => (
                      <Button
                        key={opt.value}
                        appearance={
                          classFilter === opt.value ? "primary" : "default"
                        }
                        onClick={() => setClassFilter(opt.value)}
                      >
                        {opt.label}
                      </Button>
                    ))}
                  </Inline>
                  <Textfield
                    name="entityFilter"
                    placeholder="Filter by entity (e.g. customer.tier)..."
                    value={entityFilter}
                    onChange={(e: unknown) =>
                      setEntityFilter(extractInputValue(e))
                    }
                  />
                </Stack>

                {filteredCollisions.length === 0 ? (
                  <Box
                    padding="space.150"
                    backgroundColor="color.background.neutral"
                  >
                    <Text>
                      No visible collisions match the current filters.
                    </Text>
                  </Box>
                ) : (
                  filteredCollisions.map((item) => (
                    <Box
                      key={item.id}
                      padding="space.150"
                      backgroundColor="color.background.neutral"
                    >
                      <Stack space="space.075">
                        <Inline
                          space="space.075"
                          alignBlock="center"
                          shouldWrap
                        >
                          <Lozenge appearance={verdictAppearance(item.verdict)}>
                            {verdictLabel(item.verdict)}
                          </Lozenge>
                          {item.linkedType && (
                            <Lozenge appearance="success">
                              Linked ({item.linkedType})
                            </Lozenge>
                          )}
                          {item.notePosted && (
                            <Lozenge appearance="inprogress">
                              Note posted
                            </Lozenge>
                          )}
                          <Text>
                            <Strong>
                              {item.issueAKey} ↔ {item.issueBKey}
                            </Strong>
                          </Text>
                          <Text>
                            on <Strong>{item.entityKey}</Strong> (
                            {item.confidence} confidence)
                          </Text>
                          {item.sharedEntities.length > 1 && (
                            <Text>
                              Also affects:{" "}
                              {item.sharedEntities
                                .filter((entity) => entity !== item.entityKey)
                                .join(", ")}
                            </Text>
                          )}
                        </Inline>
                        <ExpandableText text={item.reason} maxLength={180} />
                        {item.suggestedOrder && (
                          <ExpandableText
                            label="Suggested:"
                            text={item.suggestedOrder}
                            maxLength={160}
                          />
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
                <Stack space="space.050">
                  <Heading as="h2">Execution order (Lanes)</Heading>
                  <Text>
                    See which tickets can be worked on in parallel and which
                    should wait for another ticket to ship first.
                  </Text>
                </Stack>

                <Stack space="space.050">
                  <Label labelFor="lanes-input">
                    Tickets to plan (leave blank to include all colliding
                    tickets in this project)
                  </Label>
                  <Inline space="space.100" alignBlock="center" shouldWrap>
                    <Textfield
                      id="lanes-input"
                      name="lanesInput"
                      placeholder="e.g. DEMO-1, DEMO-2, DEMO-3"
                      value={lanesInput}
                      onChange={(e: unknown) =>
                        setLanesInput(extractInputValue(e))
                      }
                    />
                    <LoadingButton
                      appearance="primary"
                      isLoading={busyAction === "lanes"}
                      isDisabled={isBusy && busyAction !== "lanes"}
                      onClick={() => void handleComputeLanes()}
                    >
                      Suggest lanes
                    </LoadingButton>
                  </Inline>
                </Stack>

                {lanesError && (
                  <SectionMessage appearance="warning">
                    <Text>{lanesError}</Text>
                  </SectionMessage>
                )}

                {lanesData && (
                  <Stack space="space.100">
                    {lanesData.ignoredTokens.length > 0 && (
                      <SectionMessage appearance="warning">
                        <Text>
                          Ignored invalid ticket key(s):{" "}
                          {lanesData.ignoredTokens.join(", ")}. Use format like{" "}
                          {overview?.projectKey ?? "DEMO"}-1.
                        </Text>
                      </SectionMessage>
                    )}

                    {lanesData.missingKeys.length > 0 && (
                      <SectionMessage appearance="warning">
                        <Text>
                          Not found or no access:{" "}
                          {lanesData.missingKeys.join(", ")}.
                        </Text>
                      </SectionMessage>
                    )}

                    {lanesData.plannedKeys.length > 0 && (
                      <Text>
                        <Strong>Planned tickets:</Strong>{" "}
                        {lanesData.plannedKeys.join(", ")}
                      </Text>
                    )}

                    {lanesData.lanes.steps.length === 0 &&
                    lanesData.lanes.cycles.length === 0 &&
                    lanesData.lanes.duplicateGroups.length === 0 ? (
                      <Box
                        padding="space.150"
                        backgroundColor="color.background.neutral"
                      >
                        <Text>
                          No active collisions found to order. All tickets can
                          proceed independently.
                        </Text>
                      </Box>
                    ) : (
                      lanesData.lanes.steps.map((s) => (
                        <Box
                          key={s.step}
                          padding="space.150"
                          backgroundColor="color.background.neutral"
                        >
                          <Stack space="space.050">
                            <Inline
                              space="space.100"
                              alignBlock="center"
                              shouldWrap
                            >
                              <Lozenge
                                appearance={
                                  s.step === 1 ? "success" : "inprogress"
                                }
                                isBold
                              >
                                {s.step === 1
                                  ? "Step 1 · Start now"
                                  : `Step ${s.step} · After Step ${s.step - 1}`}
                              </Lozenge>
                              <Text>
                                <Strong>{s.tickets.join(", ")}</Strong>
                              </Text>
                            </Inline>
                          </Stack>
                        </Box>
                      ))
                    )}

                    {lanesData.lanes.duplicateGroups.length > 0 && (
                      <Box
                        padding="space.150"
                        backgroundColor="color.background.neutral"
                      >
                        <Text>
                          <Strong>Duplicate groups (merge):</Strong>{" "}
                          {lanesData.duplicateGroups
                            .map((g) => g.join(" = "))
                            .join(" | ")}
                        </Text>
                      </Box>
                    )}
                    {lanesData.cycles.length > 0 && (
                      <SectionMessage appearance="warning">
                        <Text>
                          Circular dependencies need a manual order decision:{" "}
                          {lanesData.lanes.cycles.join(", ")}
                        </Text>
                      </SectionMessage>
                    )}
                    {lanesData.blockedTickets.length > 0 && (
                      <Text>
                        Not scheduled: {lanesData.blockedTickets.join(", ")}
                      </Text>
                    )}
                  </Stack>
                )}
              </Stack>
            </Box>
          </TabPanel>

          {overview?.isAdmin && (
            <TabPanel>
              <Box paddingBlockStart="space.200">
                {(() => {
                  const parsedProjects = projectsInput
                    .split(/[\s,;]+/)
                    .map((s) => s.trim().toUpperCase())
                    .filter(Boolean);
                  const invalidProjectKeys = parsedProjects.filter(
                    (k) => !/^[A-Z0-9_]{1,32}$/.test(k),
                  );
                  const parsedBudget = Number(budgetInput);
                  const budgetInvalid =
                    !Number.isFinite(parsedBudget) ||
                    parsedBudget <= 0 ||
                    parsedBudget > 50_000_000;

                  const availableLt = settingsData?.availableLinkTypes ?? [];
                  const availableLtLower = new Set(
                    availableLt.map((lt) => lt.toLowerCase()),
                  );
                  const unknownLinks =
                    availableLt.length > 0
                      ? [depLink, dupLink, relLink]
                          .map((l) => l.trim())
                          .filter(
                            (l) =>
                              l.length === 0 ||
                              !availableLtLower.has(l.toLowerCase()),
                          )
                      : [];
                  const scanRunning =
                    overview?.latestScan?.status === "running";
                  const currentProjInList = parsedProjects.includes(
                    overview.projectKey,
                  );
                  const canSave =
                    invalidProjectKeys.length === 0 &&
                    !budgetInvalid &&
                    depLink.trim().length > 0 &&
                    dupLink.trim().length > 0 &&
                    relLink.trim().length > 0;

                  return (
                    <Stack space="space.200">
                      <Box
                        padding="space.200"
                        backgroundColor="color.background.neutral"
                      >
                        <Stack space="space.150">
                          <Heading as="h2">1. Projects & AI budget</Heading>

                          <Stack space="space.050">
                            <Label labelFor="enabled-projects">
                              Enabled project keys (comma-separated)
                            </Label>
                            <Inline
                              space="space.100"
                              alignBlock="center"
                              shouldWrap
                            >
                              <Textfield
                                id="enabled-projects"
                                name="enabledProjects"
                                placeholder="e.g. DEMO, KAN"
                                value={projectsInput}
                                onChange={(e: unknown) =>
                                  setProjectsInput(extractInputValue(e))
                                }
                              />
                              {!currentProjInList && (
                                <Button
                                  isDisabled={isBusy}
                                  onClick={() =>
                                    setProjectsInput(
                                      [
                                        ...parsedProjects,
                                        overview.projectKey,
                                      ].join(", "),
                                    )
                                  }
                                >
                                  Add {overview.projectKey}
                                </Button>
                              )}
                            </Inline>
                            <HelperMessage>
                              Only tickets in these projects are analyzed.
                              {settingsData?.accessibleProjects &&
                                settingsData.accessibleProjects.length > 0 &&
                                ` Available projects: ${settingsData.accessibleProjects
                                  .map((p) => `${p.key} (${p.name})`)
                                  .join(", ")}.`}
                            </HelperMessage>
                            {invalidProjectKeys.length > 0 && (
                              <ErrorMessage>
                                Invalid project key(s):{" "}
                                {invalidProjectKeys.join(", ")}. Use letters,
                                numbers, or underscores only.
                              </ErrorMessage>
                            )}
                          </Stack>

                          <Stack space="space.050">
                            <Label labelFor="daily-budget">
                              Daily AI token budget
                            </Label>
                            <Textfield
                              id="daily-budget"
                              name="dailyBudget"
                              value={budgetInput}
                              onChange={(e: unknown) =>
                                setBudgetInput(extractInputValue(e))
                              }
                            />
                            <HelperMessage>
                              Maximum Claude tokens (input + output) per day.
                              Default is 100000.
                            </HelperMessage>
                            {budgetInvalid && (
                              <ErrorMessage>
                                Enter a valid number between 1 and 50,000,000.
                              </ErrorMessage>
                            )}
                          </Stack>
                        </Stack>
                      </Box>

                      <Box
                        padding="space.200"
                        backgroundColor="color.background.neutral"
                      >
                        <Stack space="space.150">
                          <Heading as="h2">2. Jira link type mapping</Heading>
                          <Text>
                            Choose which Jira link types Faultline creates when
                            users click Link dependency or Link duplicate.
                          </Text>

                          <Stack space="space.050">
                            <Label labelFor="dep-link">
                              Dependency link type
                            </Label>
                            <Textfield
                              id="dep-link"
                              name="depLink"
                              value={depLink}
                              onChange={(e: unknown) =>
                                setDepLink(extractInputValue(e))
                              }
                            />
                            <HelperMessage>
                              Used for &quot;Link dependency&quot; (usually
                              Blocks).
                            </HelperMessage>
                          </Stack>

                          <Stack space="space.050">
                            <Label labelFor="dup-link">
                              Duplicate link type
                            </Label>
                            <Textfield
                              id="dup-link"
                              name="dupLink"
                              value={dupLink}
                              onChange={(e: unknown) =>
                                setDupLink(extractInputValue(e))
                              }
                            />
                            <HelperMessage>
                              Used for &quot;Link duplicate&quot; (usually
                              Duplicate).
                            </HelperMessage>
                          </Stack>

                          <Stack space="space.050">
                            <Label labelFor="rel-link">Related link type</Label>
                            <Textfield
                              id="rel-link"
                              name="relLink"
                              value={relLink}
                              onChange={(e: unknown) =>
                                setRelLink(extractInputValue(e))
                              }
                            />
                            <HelperMessage>
                              Used for general related links (usually Relates).
                            </HelperMessage>
                          </Stack>

                          {unknownLinks.length > 0 && (
                            <ErrorMessage>
                              Link type(s) not found on this Jira site:{" "}
                              {unknownLinks.join(", ")}.
                            </ErrorMessage>
                          )}

                          {availableLt.length > 0 && (
                            <Text>
                              <Strong>Available on this site:</Strong>{" "}
                              {availableLt.join(", ")}
                            </Text>
                          )}

                          <Inline>
                            <LoadingButton
                              appearance="primary"
                              isLoading={busyAction === "save-settings"}
                              isDisabled={
                                !canSave ||
                                (isBusy && busyAction !== "save-settings")
                              }
                              onClick={() => void handleSaveSettings()}
                            >
                              Save settings
                            </LoadingButton>
                          </Inline>
                        </Stack>
                      </Box>

                      <Box
                        padding="space.200"
                        backgroundColor="color.background.neutral"
                      >
                        <Stack space="space.150">
                          <Heading as="h2">
                            3. Backlog scan &amp; demo data
                          </Heading>
                          <Text>
                            Scan existing open tickets in enabled projects, or
                            load 4 sample tickets into {overview.projectKey} to
                            try Faultline right away.
                          </Text>

                          {overview.latestScan && (
                            <Inline
                              space="space.100"
                              alignBlock="center"
                              shouldWrap
                            >
                              <Lozenge
                                appearance={
                                  scanRunning ? "inprogress" : "success"
                                }
                                isBold
                              >
                                {overview.latestScan.status}
                              </Lozenge>
                              <Text>
                                Project(s): {overview.latestScan.project_key} ·{" "}
                                {overview.latestScan.processed_issues} ticket(s)
                                queued
                              </Text>
                            </Inline>
                          )}

                          <Inline space="space.100" shouldWrap>
                            <LoadingButton
                              isLoading={busyAction === "start-scan"}
                              isDisabled={
                                scanRunning ||
                                parsedProjects.length === 0 ||
                                (isBusy && busyAction !== "start-scan")
                              }
                              onClick={() => void handleStartScan()}
                            >
                              {scanRunning ? "Scan running..." : "Scan backlog"}
                            </LoadingButton>
                            <LoadingButton
                              isLoading={busyAction === "refresh-scan"}
                              isDisabled={
                                isBusy && busyAction !== "refresh-scan"
                              }
                              onClick={() => void handleRefreshScan()}
                            >
                              Refresh progress
                            </LoadingButton>
                            <Button
                              isDisabled={isBusy}
                              onClick={() => setConfirmSampleModal(true)}
                            >
                              Load sample tickets
                            </Button>
                          </Inline>
                        </Stack>
                      </Box>
                    </Stack>
                  );
                })()}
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
                isDisabled={busyAction === "load-samples"}
                onClick={() => setConfirmSampleModal(false)}
              >
                Cancel
              </Button>
              <LoadingButton
                appearance="primary"
                isLoading={busyAction === "load-samples"}
                onClick={() => void handleLoadSamples()}
              >
                Create sample tickets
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
    <ProjectPageApp />
  </React.StrictMode>,
);
