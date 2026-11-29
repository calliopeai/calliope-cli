import React from 'react';
import { Box, Text } from 'ink';
import { getInkColor } from '../../hud/api.js';
import type { WorkflowSnapshot, WorkflowHudMode, WorkflowRow } from '../workflow-progress.js';

export interface WorkflowRegionProps {
  workflows: WorkflowSnapshot[];
  mode: WorkflowHudMode;
  width: number;
}

const MAX_VISIBLE_AGENTS = 8;

function rowIndicator(row: WorkflowRow): { icon: string; colorKey: 'primary' | 'accent' | 'success' | 'error' | 'warning' | 'textDim' } {
  const s = (row.status || '').toLowerCase();
  if (s.startsWith('reviewing')) return { icon: '◈', colorKey: 'accent' };
  if (row.active || s === 'running') return { icon: '●', colorKey: 'primary' };
  if (s === 'completed') return { icon: '✓', colorKey: 'success' };
  if (s === 'failed' || s === 'denied' || s === 'escalated') return { icon: '✗', colorKey: 'error' };
  if (s === 'stopped' || s === 'cancelled' || s === 'review_required') return { icon: '⏸', colorKey: 'warning' };
  return { icon: '○', colorKey: 'textDim' };
}

export const WorkflowRegion = React.memo(function WorkflowRegion({
  workflows,
  mode,
  width,
}: WorkflowRegionProps) {
  if (mode === 'off' || workflows.length === 0) return null;

  const latest = workflows[workflows.length - 1]!;
  const activeCount = latest.agents.filter(a => a.active).length;
  const sortedAgents = mode === 'agents'
    ? [...latest.agents].sort((a, b) => Number(b.active) - Number(a.active))
    : [];
  const visibleAgents = sortedAgents.slice(0, MAX_VISIBLE_AGENTS);
  const hiddenCount = sortedAgents.length - visibleAgents.length;

  const primaryColor = getInkColor('primary');
  const accentColor = getInkColor('accent');
  const successColor = getInkColor('success');
  const errorColor = getInkColor('error');
  const warningColor = getInkColor('warning');
  const colorFor = (key: ReturnType<typeof rowIndicator>['colorKey']) => {
    switch (key) {
      case 'primary': return primaryColor;
      case 'accent': return accentColor;
      case 'success': return successColor;
      case 'error': return errorColor;
      case 'warning': return warningColor;
      default: return undefined;
    }
  };

  return (
    <Box flexDirection="column" width={width}>
      {workflows.map((workflow, wfIdx) => {
        const isLatest = wfIdx === workflows.length - 1;
        const headerPrefix = isLatest && activeCount > 0 ? `◆ ${activeCount} active │ ` : '◇ ';
        return (
          <React.Fragment key={workflow.id}>
            <Text bold={isLatest} color={isLatest && activeCount > 0 ? primaryColor : undefined} wrap="truncate-end">
              {headerPrefix}{workflow.summary}
            </Text>
            {mode === 'agents' && isLatest && visibleAgents.map(row => {
              const { icon, colorKey } = rowIndicator(row);
              const color = colorFor(colorKey);
              return (
                <Text key={row.id} wrap="truncate-end" dimColor={!row.active && colorKey === 'textDim'}>
                  {'  '}
                  <Text color={color} bold={row.active}>{icon}</Text>
                  {' '}
                  {row.label}
                </Text>
              );
            })}
            {mode === 'agents' && isLatest && hiddenCount > 0 && (
              <Text dimColor wrap="truncate-end">
                {`  +${hiddenCount} agents · /agents tree --run ${workflow.id}`}
              </Text>
            )}
          </React.Fragment>
        );
      })}
      <Text dimColor wrap="truncate-end">
        Control: /agents tree | stop|retry &lt;agent&gt; --run &lt;id&gt; · /agents hud workflows|off
      </Text>
    </Box>
  );
});
