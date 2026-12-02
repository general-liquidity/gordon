import type React from "react";
import { useState, useEffect } from "react";
import { Box, Text } from "../../ink-custom";
import { GordonSelect as Select } from "../../design-system/GordonSelect.js";
import { KeyboardHints } from "../../design-system/KeyboardHints.tsx";
import { getRiskColor, type RiskLevel } from "../../design-system/colorMap.ts";
import { useTheme } from "../../themes/ThemeProvider.tsx";
import { Divider } from "../layout/Divider.tsx";
import { useRoutedInput, FOCUS_PRIORITY } from "../../input/InputRouterContext.tsx";
import type { RuntimePlanApprovalReview } from "../../../runtime/contracts/types.ts";
import { formatPlanApprovalLines, planReviewRefusal } from "../../../app/presenters/PlanApprovalPresenter.ts";

// ============================================================================
// ApprovalDialog — Per-action approval (Claude Code permission dialog style)
//
// Standard (low/medium): Inline with dividers, no borders
// High: Bordered box with full details
// Critical: Bordered + 3-second countdown
// ============================================================================

/** Risk-kernel size-adjusted alternative to the original order. */
export interface ApprovalCounterOffer {
  symbol: string;
  side: "buy" | "sell";
  originalQuantity: number;
  adjustedQuantity: number;
}

/** Risk-kernel verdict details threaded into the approval payload. */
export interface ApprovalRiskDetails {
  riskReasons: string[];
  counterOffer?: ApprovalCounterOffer;
}

export interface ApprovalRequest {
  id: string;
  shortId: string;
  toolName: string;
  permissionScope: string;
  riskClass: "low" | "medium" | "high" | "critical";
  sideEffectLevel: string;
  reason?: string;
  /** Plain-language reasons from the risk kernel (top 3, pre-truncated). */
  riskReasons?: string[];
  counterOffer?: ApprovalCounterOffer;
  planReview?: RuntimePlanApprovalReview;
}

export type ApprovalDecision = "always" | "once" | "deny" | "modify";

interface Props {
  approval: ApprovalRequest;
  onDecision: (decision: ApprovalDecision, approvalId: string) => void;
}

const MAX_VISIBLE_REASONS = 3;

/**
 * Build the decision options for an approval. Counter-offer (when the risk
 * kernel computed a size that fits limits) is listed FIRST — it is the safe
 * default. Approving the original stays available because the request is
 * still in "pending" (not blocked) state. Critical approvals never offer
 * "always".
 */
export function buildApprovalOptions(
  approval: Pick<ApprovalRequest, "counterOffer">,
  opts: { critical?: boolean } = {},
): Array<{ label: string; value: ApprovalDecision }> {
  const options: Array<{ label: string; value: ApprovalDecision }> = [];
  if (approval.counterOffer) {
    options.push({
      label: `Reduce to ${approval.counterOffer.adjustedQuantity} ${approval.counterOffer.symbol} to fit your limits`,
      value: "modify",
    });
  }
  if (opts.critical) {
    options.push({
      label: approval.counterOffer ? "CONFIRM ORIGINAL SIZE (CRITICAL)" : "CONFIRM (CRITICAL)",
      value: "once",
    });
    options.push({ label: "DENY", value: "deny" });
    return options;
  }
  options.push({
    label: approval.counterOffer ? "Allow original size this time" : "Allow this time",
    value: "once",
  });
  options.push({ label: "Always allow this tool", value: "always" });
  options.push({ label: "Deny", value: "deny" });
  return options;
}

/** "Why this needs approval" block — top reasons from the risk kernel. */
function RiskReasons({ reasons }: { reasons?: string[] }) {
  const theme = useTheme();
  if (!reasons || reasons.length === 0) return null;
  return (
    <>
      <Text color={theme.riskWarning}> Why this needs approval:</Text>
      {reasons.slice(0, MAX_VISIBLE_REASONS).map((reason, i) => (
        <Text key={i} dimColor>
          {" "}
          {"•"} {reason}
        </Text>
      ))}
    </>
  );
}

export function ApprovalDialog({ approval, onDecision }: Props) {
  if (approval.toolName === "approve_plan") {
    return <PlanApprovalDialog approval={approval} onDecision={onDecision} />;
  }
  if (approval.riskClass === "critical") {
    return <CriticalApproval approval={approval} onDecision={onDecision} />;
  }
  if (approval.riskClass === "high") {
    return <HighApproval approval={approval} onDecision={onDecision} />;
  }
  return <StandardApproval approval={approval} onDecision={onDecision} />;
}

/** Plan consent is a review of one receipt, never a tool-wide permission. */
function PlanApprovalDialog({ approval, onDecision }: Props) {
  const theme = useTheme();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  const review = approval.planReview ?? null;
  const refusal = planReviewRefusal(review, now);
  const lines = review ? formatPlanApprovalLines(review, now) : [refusal!];
  const confirmLabel = review?.status === "ready" && review.verdict === "conditional"
    ? "Acknowledge warnings and approve this revision once"
    : "Approve this revision once";
  const options = refusal
    ? [{ label: "Dismiss stale request", value: "deny" }]
    : [{ label: "Deny", value: "deny" }, { label: confirmLabel, value: "once" }];

  return (
    <Box flexDirection="column" marginTop={1}>
      <Divider />
      <Box flexDirection="column" paddingX={2}>
        <Text bold color={theme.riskWarning}>PLAN APPROVAL [{approval.shortId}]</Text>
        {lines.map((line, index) => <Text key={index} dimColor={index > 0}> {line}</Text>)}
        <Box paddingLeft={2}>
          <Select
            options={options}
            onChange={(value) => {
              if (value === "once" && planReviewRefusal(review)) return;
              onDecision(value === "once" ? "once" : "deny", approval.id);
            }}
          />
        </Box>
      </Box>
      <Divider />
    </Box>
  );
}

// ── Standard (low/medium) — dividers, no borders ──

function StandardApproval({ approval, onDecision }: Props) {
  const theme = useTheme();
  const riskTone = getRiskColor(approval.riskClass as RiskLevel, theme);
  const [showKeys, setShowKeys] = useState(false);

  useApprovalKeyHelp(showKeys, setShowKeys);

  return (
    <Box flexDirection="column" marginTop={1}>
      <Divider />
      <Box paddingX={2} flexDirection="column">
        <Box>
          <Text color={theme.riskWarning} bold>
            {"\u26A0"} APPROVAL [{approval.shortId}]
          </Text>
        </Box>
        <Text>
          {" "}
          Gordon wants to use{" "}
          <Text bold color={theme.uiBrand}>
            `{approval.toolName}`
          </Text>
        </Text>
        <Box>
          <Text dimColor> Scope: {approval.permissionScope}</Text>
          <Text dimColor> {"\u00b7"} </Text>
          <Text color={riskTone} bold>
            Risk: {approval.riskClass.toUpperCase()}
          </Text>
        </Box>
        <RiskReasons reasons={approval.riskReasons} />
        <Text> </Text>
        <Box paddingLeft={2}>
          <Select
            options={buildApprovalOptions(approval)}
            onChange={(v) => onDecision(v as ApprovalDecision, approval.id)}
          />
        </Box>
        <ApprovalKeyHints expanded={showKeys} />
      </Box>
      <Divider />
    </Box>
  );
}

// ── High risk — bordered box ──

function HighApproval({ approval, onDecision }: Props) {
  const theme = useTheme();
  const riskTone = getRiskColor("high", theme);
  const [showKeys, setShowKeys] = useState(false);

  useApprovalKeyHelp(showKeys, setShowKeys);

  return (
    <Box flexDirection="column" marginTop={1}>
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={riskTone}
        paddingX={2}
        paddingY={1}
      >
        <Box>
          <Text color={riskTone} bold>
            {"\u26A0"} HIGH RISK APPROVAL [{approval.shortId}]
          </Text>
        </Box>
        <Text> </Text>
        <Text>
          {" "}
          Tool:{" "}
          <Text bold color={theme.uiBrand}>
            {approval.toolName}
          </Text>
        </Text>
        <Text>
          {" "}
          Scope: <Text dimColor>{approval.permissionScope}</Text>
        </Text>
        <Text>
          {" "}
          Effect: <Text color={theme.riskWarning}>{approval.sideEffectLevel}</Text>
        </Text>
        {approval.reason && <Text dimColor> {approval.reason}</Text>}
        <RiskReasons reasons={approval.riskReasons} />
        <Text> </Text>
        <Text color={riskTone}> This action has significant side effects. Review carefully.</Text>
        <Text> </Text>
        <Box paddingLeft={2}>
          <Select
            options={buildApprovalOptions(approval)}
            onChange={(v) => onDecision(v as ApprovalDecision, approval.id)}
          />
        </Box>
        <ApprovalKeyHints expanded={showKeys} />
      </Box>
    </Box>
  );
}

// ── Critical — bordered + countdown ──

function CriticalApproval({ approval, onDecision }: Props) {
  const [countdown, setCountdown] = useState(3);
  const [unlocked, setUnlocked] = useState(false);
  const [showKeys, setShowKeys] = useState(false);
  const theme = useTheme();
  const riskTone = getRiskColor("critical", theme);

  useEffect(() => {
    if (countdown <= 0) {
      setUnlocked(true);
      return;
    }
    const t = setTimeout(() => setCountdown((c) => c - 1), 1000);
    return () => clearTimeout(t);
  }, [countdown]);

  useRoutedInput(
    (input, key) => {
      if (input === "?") {
        setShowKeys((show) => !show);
        return;
      }
      if (!key.escape) return false;
      onDecision("deny", approval.id);
    },
    { id: `approval:${approval.id}`, priority: FOCUS_PRIORITY.DIALOG + 10 },
  );

  return (
    <Box flexDirection="column" marginTop={1}>
      <Box
        flexDirection="column"
        borderStyle="double"
        borderColor={riskTone}
        paddingX={2}
        paddingY={1}
      >
        <Box>
          <Text color={riskTone} bold inverse>
            {" CRITICAL "}
          </Text>
          <Text color={riskTone} bold>
            {" "}
            APPROVAL [{approval.shortId}]
          </Text>
        </Box>
        <Text> </Text>
        <Text>
          {" "}
          Tool:{" "}
          <Text bold color={theme.uiBrand}>
            {approval.toolName}
          </Text>
        </Text>
        <Text>
          {" "}
          Scope: <Text dimColor>{approval.permissionScope}</Text>
        </Text>
        <Text>
          {" "}
          Effect:{" "}
          <Text color={riskTone} bold>
            {approval.sideEffectLevel}
          </Text>
        </Text>
        {approval.reason && <Text dimColor> {approval.reason}</Text>}
        <RiskReasons reasons={approval.riskReasons} />
        <Text> </Text>
        <Text color={riskTone} bold>
          {" "}
          {"\u26A0"} CRITICAL — This action may be irreversible.
        </Text>
        <Text> </Text>
        {!unlocked ? (
          <Text dimColor> Confirm available in {countdown}s... (Esc to deny)</Text>
        ) : (
          <Box paddingLeft={2}>
            <Select
              options={buildApprovalOptions(approval, { critical: true })}
              onChange={(v) => onDecision(v as ApprovalDecision, approval.id)}
            />
          </Box>
        )}
        <ApprovalKeyHints expanded={showKeys} />
      </Box>
    </Box>
  );
}

function useApprovalKeyHelp(
  showKeys: boolean,
  setShowKeys: (updater: (show: boolean) => boolean) => void,
): void {
  useRoutedInput(
    (input) => {
      if (input !== "?") return false;
      setShowKeys(() => !showKeys);
    },
    { id: "approval-keys", priority: FOCUS_PRIORITY.DIALOG + 10 },
  );
}

function ApprovalKeyHints({ expanded }: { expanded: boolean }): React.ReactElement {
  return (
    <Box flexDirection="column" marginTop={1}>
      <KeyboardHints
        hints={[
          { keys: "↑↓", label: "choose" },
          { keys: "enter", label: "confirm" },
          { keys: "?", label: "keys" },
        ]}
      />
      {expanded && (
        <Box flexDirection="column" paddingLeft={2}>
          <Text dimColor>? keys —</Text>
          <Text dimColor> ↑↓ choose an option</Text>
          <Text dimColor> Enter confirm selection</Text>
          <Text dimColor> Esc cancels stream, not this approval</Text>
        </Box>
      )}
    </Box>
  );
}
