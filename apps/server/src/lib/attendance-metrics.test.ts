import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeAttendanceMetrics, type AttendanceRow } from './attendance-metrics.js';

const t0 = new Date('2026-12-01T12:00:00Z');
const at = (h: number) => new Date(t0.getTime() + h * 3_600_000);
const row = (over: Partial<AttendanceRow>): AttendanceRow => ({
  createdAt: t0, firstEntryKind: 'ENTRY', customerMessageAt: null, firstContactAt: null, contactAssignedAt: null,
  externalContactAt: null, proposalAt: null, agreementAt: null, wonAt: null, ...over,
});

test('clique sozinho não vira oportunidade; clique que virou conversa conta', () => {
  const m = computeAttendanceMetrics([
    row({ firstEntryKind: 'INTENT' }),
    row({ firstEntryKind: 'INTENT', customerMessageAt: at(1) }),
    row({}),
  ]);
  assert.equal(m.total, 3);
  assert.equal(m.clicks, 2);
  assert.equal(m.intentOnly, 1);
  assert.equal(m.opportunities, 2);
  assert.equal(m.firstMessage, 1);
  assert.equal(m.withoutResponse, 2);
});

test('etapas contadas separadamente, cada uma pelo próprio evento', () => {
  const m = computeAttendanceMetrics([
    row({ customerMessageAt: at(0), firstContactAt: at(1), contactAssignedAt: at(0.5), proposalAt: at(5), agreementAt: at(9), wonAt: at(30) }),
    row({ firstContactAt: at(2), contactAssignedAt: at(0), externalContactAt: at(2) }),
    row({ customerMessageAt: at(0) }),
  ]);
  assert.deepEqual(
    [m.opportunities, m.firstMessage, m.responded, m.externalConfirmed, m.proposal, m.agreement, m.won, m.withoutResponse],
    [3, 2, 2, 1, 1, 1, 1, 1],
  );
});

test('tempo de resposta desde a entrada e desde a atribuição, separados', () => {
  const m = computeAttendanceMetrics([
    // Entrou às 0 h, ficou na fila, atribuído às 6 h, respondido às 7 h.
    row({ createdAt: at(0), contactAssignedAt: at(6), firstContactAt: at(7) }),
    row({ createdAt: at(0), contactAssignedAt: at(0), firstContactAt: at(1) }),
    row({ createdAt: at(0), contactAssignedAt: at(0), firstContactAt: at(3) }),
  ]);
  assert.equal(m.hoursFromEntry.median, 3);
  assert.equal(m.hoursFromEntry.p90, 7);
  assert.equal(m.hoursFromAssignment.median, 1);
  assert.equal(m.hoursFromAssignment.p90, 3);
  assert.equal(m.hoursFromEntry.samples, 3);
});

test('sem dados: tempos nulos, nada inventado', () => {
  const m = computeAttendanceMetrics([]);
  assert.equal(m.opportunities, 0);
  assert.equal(m.hoursFromEntry.median, null);
  assert.equal(m.hoursFromAssignment.p90, null);
});
