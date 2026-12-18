import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  AccountManager,
  commonQuotaEvidence,
  familyQuotaExhaustedOnly,
  isCommonQuotaExhausted,
  requiresRelogin,
  LOGIN_EXPIRY_SOON_MS,
} from '../src/account-manager.js';
import { parseRateLimitHeaders } from '../src/quota.js';

describe('parseRateLimitHeaders', () => {
  it('parses unified quota utilization and reset headers', () => {
    const parsed = parseRateLimitHeaders({
      'anthropic-ratelimit-unified-5h-utilization': '0.76',
      'anthropic-ratelimit-unified-7d-utilization': '0.51',
      'anthropic-ratelimit-unified-5h-reset': '1780582800',
      'anthropic-ratelimit-unified-7d-reset': '1780702800',
      'anthropic-ratelimit-unified-status': 'allowed_warning',
    });

    assert.equal(parsed.unified5h, 0.76);
    assert.equal(parsed.unified7d, 0.51);
    assert.equal(parsed.unified5hReset, 1780582800000);
    assert.equal(parsed.unified7dReset, 1780702800000);
    assert.equal(parsed.unifiedStatus, 'allowed_warning');
  });
});

describe('AccountManager', () => {
  it('normalizes an out-of-range switch threshold before selecting quota targets', () => {
    const manager = new AccountManager({
      accounts: [
        { id: 'exhausted', type: 'oauth' },
        { id: 'available', type: 'oauth' },
      ],
      switchThreshold: 1.5,
      now: () => 1000,
    });
    manager.updateQuota('exhausted', {
      'anthropic-ratelimit-unified-5h-utilization': '1',
      'anthropic-ratelimit-unified-5h-reset': '10',
    });
    manager.updateQuota('available', {
      'anthropic-ratelimit-unified-5h-utilization': '0.2',
    });

    assert.equal(manager.switchThreshold, 1);
    assert.equal(manager.getActiveAccount().id, 'available');
  });

  it('switches to the emptiest known account when 5h quota reaches threshold', () => {
    const manager = new AccountManager({
      accounts: [
        { id: 'acct_1', name: 'a@example.com', type: 'oauth' },
        { id: 'acct_2', name: 'b@example.com', type: 'oauth' },
        { id: 'acct_3', name: 'c@example.com', type: 'oauth' },
      ],
      switchThreshold: 1,
      now: () => 1000,
    });
    manager.updateQuota('acct_2', {
      'anthropic-ratelimit-unified-5h-utilization': '0.72',
      'anthropic-ratelimit-unified-7d-utilization': '0.61',
    });
    manager.updateQuota('acct_3', {
      'anthropic-ratelimit-unified-5h-utilization': '0.23',
      'anthropic-ratelimit-unified-7d-utilization': '0.34',
    });

    manager.updateQuota('acct_1', {
      'anthropic-ratelimit-unified-5h-utilization': '1',
      'anthropic-ratelimit-unified-5h-reset': '10',
    });

    assert.equal(manager.getActiveAccount().id, 'acct_3');
  });

  it('switches every model family away from common token and request exhaustion', () => {
    for (const reasonKind of ['token', 'request']) {
      for (const modelFamily of ['fable', null]) {
        const manager = new AccountManager({
          accounts: [
            { id: 'acct_1', name: 'a@example.com', type: 'oauth' },
            { id: 'acct_2', name: 'b@example.com', type: 'oauth' },
          ],
          switchThreshold: 1,
          now: () => 1000,
        });
        manager.updateQuota('acct_2', {
          'anthropic-ratelimit-unified-5h-utilization': '0.2',
          'anthropic-ratelimit-unified-7d-utilization': '0.3',
        });
        manager.updateQuota('acct_1', reasonKind === 'token'
          ? {
              'anthropic-ratelimit-tokens-limit': '1000',
              'anthropic-ratelimit-tokens-remaining': '0',
            }
          : {
              'anthropic-ratelimit-requests-limit': '100',
              'anthropic-ratelimit-requests-remaining': '0',
            });

        assert.equal(manager.getActiveAccount(modelFamily)?.id, 'acct_2', `${reasonKind}/${modelFamily || 'other'}`);
      }
    }
  });

  it('prefers a ready account with a soon weekly reset over a lower-usage account', () => {
    const manager = new AccountManager({
      accounts: [
        { id: 'current', name: 'current@example.com', type: 'oauth' },
        { id: 'soon-weekly', name: 'soon@example.com', type: 'oauth' },
        { id: 'later-low-usage', name: 'later@example.com', type: 'oauth' },
      ],
      switchThreshold: 1,
      now: () => 1000,
    });
    manager.updateQuota('soon-weekly', {
      'anthropic-ratelimit-unified-5h-utilization': '0.33',
      'anthropic-ratelimit-unified-7d-utilization': '0.08',
      'anthropic-ratelimit-unified-7d-reset': '100',
    });
    manager.updateQuota('later-low-usage', {
      'anthropic-ratelimit-unified-5h-utilization': '0.05',
      'anthropic-ratelimit-unified-7d-utilization': '0.02',
      'anthropic-ratelimit-unified-7d-reset': '500000',
    });
    manager.updateQuota('current', {
      'anthropic-ratelimit-unified-5h-utilization': '1',
      'anthropic-ratelimit-unified-5h-reset': '20',
    });

    assert.equal(manager.getActiveAccount().id, 'soon-weekly');
  });

  it('proactively rebalances to a ready account with a soon weekly reset after usage refresh', () => {
    const manager = new AccountManager({
      accounts: [
        { id: 'current', name: 'current@example.com', type: 'oauth' },
        { id: 'soon-weekly', name: 'soon@example.com', type: 'oauth' },
      ],
      currentAccountId: 'current',
      switchThreshold: 1,
      now: () => 1000,
    });
    manager.updateQuota('current', {
      'anthropic-ratelimit-unified-5h-utilization': '0.12',
      'anthropic-ratelimit-unified-7d-utilization': '0.30',
      'anthropic-ratelimit-unified-7d-reset': '500000',
    });
    manager.updateQuota('soon-weekly', {
      'anthropic-ratelimit-unified-5h-utilization': '0.33',
      'anthropic-ratelimit-unified-7d-utilization': '0.07',
      'anthropic-ratelimit-unified-7d-reset': '100',
    });

    assert.equal(manager.rebalanceActiveAccount().id, 'soon-weekly');
    assert.equal(manager.getCurrentAccount().id, 'soon-weekly');
    assert.equal(manager.getStatus().events[0].reason, 'weekly-reset-priority');
  });

  it('does not proactively rebalance ordinary available accounts without a soon weekly reset', () => {
    const manager = new AccountManager({
      accounts: [
        { id: 'current', name: 'current@example.com', type: 'oauth' },
        { id: 'lower-usage', name: 'lower@example.com', type: 'oauth' },
      ],
      currentAccountId: 'current',
      switchThreshold: 1,
      now: () => 1000,
    });
    manager.updateQuota('current', {
      'anthropic-ratelimit-unified-5h-utilization': '0.40',
      'anthropic-ratelimit-unified-7d-utilization': '0.45',
    });
    manager.updateQuota('lower-usage', {
      'anthropic-ratelimit-unified-5h-utilization': '0.05',
      'anthropic-ratelimit-unified-7d-utilization': '0.02',
    });

    assert.equal(manager.rebalanceActiveAccount().id, 'current');
    assert.equal(manager.getCurrentAccount().id, 'current');
  });

  it('does not switch when quota is exhausted but no known available target exists', () => {
    const manager = new AccountManager({
      accounts: [
        { id: 'acct_1', name: 'a@example.com', type: 'oauth' },
        { id: 'acct_2', name: 'b@example.com', type: 'oauth' },
      ],
      switchThreshold: 1,
      now: () => 1000,
    });

    manager.updateQuota('acct_1', {
      'anthropic-ratelimit-unified-7d-utilization': '1',
      'anthropic-ratelimit-unified-7d-reset': '10',
    });

    assert.equal(manager.getActiveAccount(), null);
    assert.equal(manager.getCurrentAccount().id, 'acct_1');
    assert.equal(manager.getFallbackAccount().id, 'acct_1');
  });

  it('keeps the current quota-exhausted account when no available target exists', () => {
    const manager = new AccountManager({
      accounts: [
        { id: 'weekly-a', name: 'weekly-a@example.com', type: 'oauth' },
        { id: 'dev', name: 'dev@example.com', type: 'oauth' },
        { id: 'weekly-b', name: 'weekly-b@example.com', type: 'oauth' },
      ],
      switchThreshold: 1,
      now: () => 1000,
    });

    manager.updateQuota('weekly-a', {
      'anthropic-ratelimit-unified-7d-utilization': '1',
      'anthropic-ratelimit-unified-7d-reset': '100',
    });
    manager.updateQuota('dev', {
      'anthropic-ratelimit-unified-5h-utilization': '1',
      'anthropic-ratelimit-unified-5h-reset': '10',
      'anthropic-ratelimit-unified-7d-utilization': '0.41',
    });
    manager.updateQuota('weekly-b', {
      'anthropic-ratelimit-unified-7d-utilization': '1',
      'anthropic-ratelimit-unified-7d-reset': '50',
    });

    assert.equal(manager.getActiveAccount(), null);
    assert.equal(manager.getFallbackAccount().id, 'weekly-a');
    assert.equal(manager.getCurrentAccount().id, 'weekly-a');
  });

  it('prepares resume on the available account immediately when one exists', () => {
    const manager = new AccountManager({
      accounts: [
        { id: 'current', name: 'current@example.com', type: 'oauth' },
        { id: 'available', name: 'available@example.com', type: 'oauth' },
      ],
      switchThreshold: 1,
      now: () => 1000,
    });
    manager.updateQuota('current', {
      'anthropic-ratelimit-unified-5h-utilization': '1',
      'anthropic-ratelimit-unified-5h-reset': '20',
    });
    manager.updateQuota('available', {
      'anthropic-ratelimit-unified-5h-utilization': '0.1',
      'anthropic-ratelimit-unified-7d-utilization': '0.2',
    });

    const target = manager.prepareResumeTarget();

    assert.equal(target.ok, true);
    assert.equal(target.action, 'ready');
    assert.equal(target.account, 'available');
    assert.equal(target.switched, true);
    assert.equal(target.resumeAtEpoch, 1);
    assert.equal(manager.getCurrentAccount().id, 'available');
  });

  it('prepares resume on the exhausted account with the shortest reset', () => {
    const manager = new AccountManager({
      accounts: [
        { id: 'weekly-a', name: 'weekly-a@example.com', type: 'oauth' },
        { id: 'dev', name: 'dev@example.com', type: 'oauth' },
        { id: 'weekly-b', name: 'weekly-b@example.com', type: 'oauth' },
      ],
      switchThreshold: 1,
      now: () => 1000,
    });
    manager.updateQuota('weekly-a', {
      'anthropic-ratelimit-unified-7d-utilization': '1',
      'anthropic-ratelimit-unified-7d-reset': '100',
    });
    manager.updateQuota('dev', {
      'anthropic-ratelimit-unified-5h-utilization': '1',
      'anthropic-ratelimit-unified-5h-reset': '10',
    });
    manager.updateQuota('weekly-b', {
      'anthropic-ratelimit-unified-7d-utilization': '1',
      'anthropic-ratelimit-unified-7d-reset': '50',
    });

    const target = manager.prepareResumeTarget();

    assert.equal(target.ok, true);
    assert.equal(target.action, 'wait');
    assert.equal(target.account, 'dev');
    assert.equal(target.window, '5h');
    assert.equal(target.resumeAt, '1970-01-01T00:00:10.000Z');
    assert.equal(target.resumeAtEpoch, 10);
    assert.equal(target.waitMs, 9000);
    assert.equal(target.switched, true);
    assert.equal(manager.getCurrentAccount().id, 'dev');
    assert.equal(manager.getStatus().events[0].type, 'fallback-switch');
  });

  it('does not prepare an unknown-usage account as immediately ready', () => {
    const manager = new AccountManager({
      accounts: [
        { id: 'unknown', name: 'unknown@example.com', type: 'oauth' },
      ],
      switchThreshold: 1,
      now: () => 1000,
    });

    const target = manager.prepareResumeTarget();

    assert.equal(target.ok, false);
    assert.equal(target.action, 'unavailable');
    assert.equal(target.reason, 'no-resume-target');
  });

  it('starts on the configured active account', () => {
    const manager = new AccountManager({
      accounts: [
        { id: 'acct_1', name: 'a@example.com', type: 'oauth' },
        { id: 'acct_2', name: 'b@example.com', type: 'oauth' },
      ],
      currentAccountId: 'acct_2',
    });

    assert.equal(manager.getCurrentAccount().id, 'acct_2');
  });

  it('reports the configured current account as active in status', () => {
    const manager = new AccountManager({
      accounts: [
        { id: 'acct_1', name: 'a@example.com', type: 'oauth' },
        { id: 'acct_2', name: 'b@example.com', type: 'oauth' },
      ],
      currentAccountId: 'acct_2',
    });

    assert.equal(manager.getStatus().currentAccount, 'acct_2');
    assert.equal(manager.getStatus().accounts[1].status, 'active');
  });

  it('makes quota-limited accounts available after reset time passes', () => {
    let now = 1000;
    const manager = new AccountManager({
      accounts: [
        { id: 'acct_1', name: 'a@example.com', type: 'oauth' },
        { id: 'acct_2', name: 'b@example.com', type: 'oauth' },
      ],
      switchThreshold: 1,
      now: () => now,
    });
    manager.updateQuota('acct_2', {
      'anthropic-ratelimit-unified-5h-utilization': '0.5',
      'anthropic-ratelimit-unified-7d-utilization': '0.5',
    });

    manager.updateQuota('acct_1', {
      'anthropic-ratelimit-unified-7d-utilization': '1',
      'anthropic-ratelimit-unified-7d-reset': '2',
    });

    assert.equal(manager.getActiveAccount().id, 'acct_2');
    now = 2500;
    manager.switchTo('acct_1');

    assert.equal(manager.getActiveAccount().id, 'acct_1');
  });

  it('reports status without credentials', () => {
    const manager = new AccountManager({
      accounts: [
        { id: 'acct_1', name: 'a@example.com', type: 'oauth', accessToken: 'secret' },
      ],
      now: () => 1000,
    });

    manager.updateUsage('acct_1', { inputTokens: 10, outputTokens: 20 });
    const status = manager.getStatus();

    assert.equal(status.currentAccount, 'acct_1');
    assert.equal(status.accounts[0].id, 'acct_1');
    assert.equal(status.accounts[0].name, 'a@example.com');
    assert.equal(status.accounts[0].usage.totalInputTokens, 10);
    assert.equal(JSON.stringify(status).includes('secret'), false);
  });

  it('does not switch accounts for retry-after throttling', () => {
    let now = 1000;
    const manager = new AccountManager({
      accounts: [
        { id: 'acct_1', name: 'a@example.com', type: 'oauth' },
        { id: 'acct_2', name: 'b@example.com', type: 'oauth' },
      ],
      now: () => now,
    });

    manager.markRateLimited('acct_1', 10);

    assert.equal(manager.getActiveAccount(), null);
    assert.equal(manager.getCurrentAccount().id, 'acct_1');
    assert.equal(manager.getFallbackAccount().id, 'acct_1');
    now = 12000;
    manager.switchTo('acct_1');
    assert.equal(manager.getActiveAccount().id, 'acct_1');
  });

  it('switches from an OAuth refresh cooldown to a known available account', () => {
    const manager = new AccountManager({
      accounts: [
        { id: 'acct_1', name: 'a@example.com', type: 'oauth' },
        { id: 'acct_2', name: 'b@example.com', type: 'oauth' },
      ],
      now: () => 1000,
    });
    manager.updateQuota('acct_2', {
      'anthropic-ratelimit-unified-5h-utilization': '0.1',
      'anthropic-ratelimit-unified-7d-utilization': '0.2',
    });

    manager.markCredentialRefreshRateLimited('acct_1', 60);

    assert.equal(manager.getActiveAccount().id, 'acct_2');
    assert.equal(manager.getCurrentAccount().id, 'acct_2');
    assert.equal(manager.getStatus().accounts[0].unavailableReason.type, 'oauth_refresh_rate_limit');
  });

  it('treats a local OAuth refresh retry as a credential cooldown', () => {
    const manager = new AccountManager({
      accounts: [
        {
          id: 'acct_1',
          name: 'a@example.com',
          type: 'oauth',
          credentialRevision: 'revision-1',
        },
        { id: 'acct_2', name: 'b@example.com', type: 'oauth' },
      ],
      now: () => 1000,
    });
    manager.updateQuota('acct_2', {
      'anthropic-ratelimit-unified-5h-utilization': '0.1',
      'anthropic-ratelimit-unified-7d-utilization': '0.2',
    });

    manager.markCredentialRefreshDeferred('acct_1', 60, { retryAfterSource: 'fixed' });

    assert.equal(manager.getActiveAccount().id, 'acct_2');
    assert.equal(manager.getStatus().accounts[0].unavailableReason.type, 'oauth_refresh_retry');

    manager.markAuthenticated('acct_1');
    assert.equal(manager.getStatus().accounts[0].unavailableReason, null);

    manager.markCredentialRefreshDeferred('acct_1', 60, { retryAfterSource: 'fixed' });
    manager.replaceAccounts([
      {
        id: 'acct_1',
        name: 'a@example.com',
        type: 'oauth',
        credentialRevision: 'revision-2',
      },
      { id: 'acct_2', name: 'b@example.com', type: 'oauth' },
    ]);

    assert.equal(manager.getStatus().accounts[0].unavailableReason, null);
  });

  it('falls back to the current throttled account before an exhausted alternate', () => {
    const manager = new AccountManager({
      accounts: [
        { id: 'throttled', name: 'a@example.com', type: 'oauth' },
        { id: 'exhausted', name: 'b@example.com', type: 'oauth' },
      ],
      now: () => 1000,
    });
    manager.markRateLimited('throttled', 60);
    manager.updateQuota('exhausted', {
      'anthropic-ratelimit-unified-7d-utilization': '1',
      'anthropic-ratelimit-unified-7d-reset': '10',
    });

    assert.equal(manager.getActiveAccount(), null);
    assert.equal(manager.getFallbackAccount().id, 'throttled');
  });

  it('does not fall back to an exhausted alternate when the current account has an auth error', () => {
    const manager = new AccountManager({
      accounts: [
        { id: 'current', name: 'current@example.com', type: 'oauth' },
        { id: 'exhausted', name: 'exhausted@example.com', type: 'oauth' },
      ],
      now: () => 1000,
    });
    manager.markError('current', 'oauth_refresh_failed', 'OAuth token refresh failed');
    manager.updateQuota('exhausted', {
      'anthropic-ratelimit-unified-7d-utilization': '1',
      'anthropic-ratelimit-unified-7d-reset': '10',
    });

    assert.equal(manager.getActiveAccount(), null);
    assert.equal(manager.getFallbackAccount().id, 'current');
    assert.equal(manager.getCurrentAccount().id, 'current');
  });

  it('switches from an errored current account to a known available alternate', () => {
    const manager = new AccountManager({
      accounts: [
        { id: 'current', name: 'current@example.com', type: 'oauth' },
        { id: 'available', name: 'available@example.com', type: 'oauth' },
      ],
      now: () => 1000,
    });
    manager.markError('current', 'oauth_refresh_failed', 'OAuth token refresh failed');
    manager.updateQuota('available', {
      'anthropic-ratelimit-unified-5h-utilization': '0.1',
      'anthropic-ratelimit-unified-7d-utilization': '0.2',
    });

    assert.equal(manager.getActiveAccount().id, 'available');
    assert.equal(manager.getCurrentAccount().id, 'available');
    assert.equal(manager.getStatus().accounts[0].status, 'error');
  });

  it('keeps an errored previous account marked as error after a manual switch', () => {
    const manager = new AccountManager({
      accounts: [
        { id: 'current', name: 'current@example.com', type: 'oauth' },
        { id: 'available', name: 'available@example.com', type: 'oauth' },
      ],
      now: () => 1000,
    });
    manager.markError('current', 'oauth_refresh_failed', 'OAuth token refresh failed');
    manager.switchTo('available');

    assert.equal(manager.getCurrentAccount().id, 'available');
    assert.equal(manager.getStatus().accounts[0].status, 'error');
  });

  it('keeps authentication errors ahead of stale quota exhaustion', () => {
    const manager = new AccountManager({
      accounts: [{ id: 'acct_1', name: 'a@example.com', type: 'oauth' }],
      now: () => 1000,
    });
    manager.markError('acct_1', 'oauth_refresh_failed', 'OAuth token refresh failed');
    manager.updateQuota('acct_1', {
      'anthropic-ratelimit-unified-7d-utilization': '1',
      'anthropic-ratelimit-unified-7d-reset': '10',
    });

    const account = manager.getStatus().accounts[0];
    assert.equal(account.status, 'error');
    assert.deepEqual(account.unavailableReason, {
      type: 'oauth_refresh_failed',
      message: 'OAuth token refresh failed',
      at: '1970-01-01T00:00:01.000Z',
    });
    assert.equal(manager.selectBestExhaustedFallback(), null);
  });

  it('clears a stale authentication error after authenticated usage succeeds', () => {
    const manager = new AccountManager({
      accounts: [{ id: 'acct_1', name: 'a@example.com', type: 'oauth' }],
      now: () => 1000,
    });
    manager.markError('acct_1', 'oauth_refresh_failed', 'OAuth token refresh failed');

    manager.applyUsage('acct_1', {
      five_hour: { utilization: 0.1, resets_at: null },
      seven_day: { utilization: 0.2, resets_at: null },
    });

    const account = manager.getStatus().accounts[0];
    assert.equal(account.status, 'active');
    assert.equal(account.unavailableReason, null);
  });

  it('replaces account metadata for server reload', () => {
    const manager = new AccountManager({
      accounts: [{ id: 'acct_1', name: 'a@example.com', type: 'oauth' }],
      now: () => 1000,
    });

    manager.replaceAccounts([
      { id: 'acct_2', name: 'b@example.com', type: 'oauth', accountUuid: 'uuid-2' },
    ]);

    const status = manager.getStatus();
    assert.equal(status.currentAccount, 'acct_2');
    assert.equal(status.accounts.length, 1);
    assert.equal(status.accounts[0].name, 'b@example.com');
    assert.equal(status.accounts[0].accountUuid, 'uuid-2');
  });

  it('allows an errored existing account to be retried after its credential revision changes', () => {
    const manager = new AccountManager({
      accounts: [
        {
          id: 'acct_1',
          name: 'a@example.com',
          type: 'oauth',
          credentialRevision: 'revision-1',
        },
        {
          id: 'acct_2',
          name: 'b@example.com',
          type: 'oauth',
          credentialRevision: 'revision-1',
        },
      ],
      now: () => 1000,
    });
    manager.markError('acct_1', 'oauth_refresh_failed', 'OAuth token refresh failed');

    manager.replaceAccounts([
      {
        id: 'acct_1',
        name: 'a@example.com',
        type: 'oauth',
        credentialRevision: 'revision-2',
      },
      {
        id: 'acct_2',
        name: 'b@example.com',
        type: 'oauth',
        credentialRevision: 'revision-1',
      },
    ]);

    assert.equal(manager.getActiveAccount().id, 'acct_1');
    assert.equal(manager.accounts[0].credentialRevision, 'revision-2');
    assert.equal(manager.accounts[0].errorReason, null);
    assert.equal(manager.getStatus().accounts[0].unavailableReason, null);
  });

  it('clears quota and usage when a reloaded account has a new credential identity', () => {
    const manager = new AccountManager({
      accounts: [{
        id: 'acct_1',
        name: 'a@example.com',
        type: 'oauth',
        accountUuid: 'uuid-1',
        credentialRevision: 'revision-1',
      }],
      now: () => 1000,
    });
    manager.updateQuota('acct_1', {
      'anthropic-ratelimit-unified-5h-utilization': '0.8',
      'anthropic-ratelimit-unified-5h-reset': '3600',
      'anthropic-ratelimit-unified-7d-utilization': '0.6',
      'anthropic-ratelimit-unified-7d-reset': '7200',
      'anthropic-ratelimit-tokens-limit': '1000',
      'anthropic-ratelimit-tokens-remaining': '200',
    });
    manager.applyUsage('acct_1', {
      scoped_weekly: [{
        key: 'fable',
        label: 'Fable',
        utilization: 0.7,
        resets_at: '2026-07-07T00:00:00Z',
      }],
    });
    manager.updateUsage('acct_1', { inputTokens: 100, outputTokens: 50 });

    manager.replaceAccounts([{
      id: 'acct_1',
      name: 'a@example.com',
      type: 'oauth',
      accountUuid: 'uuid-2',
      credentialRevision: 'revision-2',
    }]);

    const account = manager.getStatus().accounts[0];
    assert.equal(account.accountUuid, 'uuid-2');
    assert.deepEqual(account.quota, {
      unified5h: null,
      unified7d: null,
      unified5hReset: null,
      unified7dReset: null,
      weeklyScoped: [],
      unifiedStatus: null,
      tokensLimit: null,
      tokensRemaining: null,
      requestsLimit: null,
      requestsRemaining: null,
      resetsAt: null,
      usageUpdatedAt: null,
      usageSource: null,
    });
    assert.deepEqual(account.usage, {
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheReadTokens: 0,
      totalCacheCreation1hTokens: 0,
      totalCacheCreation5mTokens: 0,
      totalRequests: 0,
      lastUsed: null,
    });
  });

  it('clears quota and usage when only a reloaded account UUID changes', () => {
    const manager = new AccountManager({
      accounts: [{
        id: 'acct_1',
        name: 'a@example.com',
        type: 'oauth',
        accountUuid: 'uuid-1',
        credentialRevision: 'revision-1',
      }],
      now: () => 1000,
    });
    manager.updateQuota('acct_1', {
      'anthropic-ratelimit-unified-5h-utilization': '0.8',
      'anthropic-ratelimit-unified-5h-reset': '3600',
    });
    manager.updateUsage('acct_1', { inputTokens: 100, outputTokens: 50 });

    manager.replaceAccounts([{
      id: 'acct_1',
      name: 'a@example.com',
      type: 'oauth',
      accountUuid: 'uuid-2',
      credentialRevision: 'revision-1',
    }]);

    const account = manager.getStatus().accounts[0];
    assert.equal(account.quota.unified5h, null);
    assert.equal(account.quota.unified5hReset, null);
    assert.deepEqual(account.usage, {
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheReadTokens: 0,
      totalCacheCreation1hTokens: 0,
      totalCacheCreation5mTokens: 0,
      totalRequests: 0,
      lastUsed: null,
    });
  });

  it('keeps an OAuth error when the credential revision is unchanged', () => {
    const manager = new AccountManager({
      accounts: [{
        id: 'acct_1',
        name: 'a@example.com',
        type: 'oauth',
        credentialRevision: 'revision-1',
      }],
      now: () => 1000,
    });
    manager.markError('acct_1', 'oauth_refresh_failed', 'OAuth token refresh failed');

    manager.replaceAccounts([{
      id: 'acct_1',
      name: 'a@example.com',
      type: 'oauth',
      credentialRevision: 'revision-1',
    }]);

    const account = manager.getStatus().accounts[0];
    assert.equal(account.status, 'error');
    assert.equal(account.unavailableReason.type, 'oauth_refresh_failed');
  });

  it('clears only the changed account OAuth cooldown after credential reload', () => {
    const manager = new AccountManager({
      accounts: [
        {
          id: 'acct_1',
          name: 'a@example.com',
          type: 'oauth',
          credentialRevision: 'revision-1',
        },
        {
          id: 'acct_2',
          name: 'b@example.com',
          type: 'oauth',
          credentialRevision: 'revision-1',
        },
      ],
      now: () => 1000,
    });
    manager.markCredentialRefreshRateLimited('acct_1', 3600, {
      retryAfterSource: 'fallback',
    });
    manager.markCredentialRefreshRateLimited('acct_2', 3600, {
      retryAfterSource: 'fallback',
    });

    manager.replaceAccounts([
      {
        id: 'acct_1',
        name: 'a@example.com',
        type: 'oauth',
        credentialRevision: 'revision-2',
      },
      {
        id: 'acct_2',
        name: 'b@example.com',
        type: 'oauth',
        credentialRevision: 'revision-1',
      },
    ]);

    const status = manager.getStatus();
    assert.equal(status.accounts[0].status, 'active');
    assert.equal(status.accounts[0].rateLimitedUntil, null);
    assert.equal(status.accounts[0].unavailableReason, null);
    assert.equal(status.accounts[1].status, 'throttled');
    assert.notEqual(status.accounts[1].rateLimitedUntil, null);
    assert.equal(status.accounts[1].unavailableReason.type, 'oauth_refresh_rate_limit');
    assert.equal(manager.accounts[0].credentialRevision, 'revision-2');
    assert.equal(manager.accounts[1].credentialRevision, 'revision-1');
  });

  it('keeps OAuth state when either credential revision is missing', () => {
    const manager = new AccountManager({
      accounts: [
        {
          id: 'existing-revision',
          name: 'a@example.com',
          type: 'oauth',
          credentialRevision: 'revision-1',
        },
        { id: 'new-revision', name: 'b@example.com', type: 'oauth' },
      ],
      now: () => 1000,
    });
    manager.markError(
      'existing-revision',
      'oauth_refresh_failed',
      'OAuth token refresh failed',
    );
    manager.markCredentialRefreshRateLimited('new-revision', 3600, {
      retryAfterSource: 'fallback',
    });

    manager.replaceAccounts([
      { id: 'existing-revision', name: 'a@example.com', type: 'oauth' },
      {
        id: 'new-revision',
        name: 'b@example.com',
        type: 'oauth',
        credentialRevision: 'revision-1',
      },
    ]);

    const status = manager.getStatus();
    assert.equal(status.accounts[0].status, 'error');
    assert.equal(status.accounts[0].unavailableReason.type, 'oauth_refresh_failed');
    assert.equal(status.accounts[1].status, 'throttled');
    assert.equal(status.accounts[1].unavailableReason.type, 'oauth_refresh_rate_limit');
    assert.equal(manager.accounts[0].credentialRevision, 'revision-1');
    assert.equal(manager.accounts[1].credentialRevision, 'revision-1');
  });

  it('does not restore a credential error from an older credential revision', () => {
    const manager = new AccountManager({
      accounts: [{
        id: 'acct_1',
        name: 'a@example.com',
        type: 'oauth',
        credentialRevision: 'revision-2',
      }],
      now: () => 1000,
    });

    manager.restoreState({
      version: 1,
      currentAccount: 'acct_1',
      accounts: [{
        id: 'acct_1',
        credentialRevision: 'revision-1',
        status: 'error',
        quota: {},
        usage: {},
        rateLimitedUntil: new Date(61_000).toISOString(),
        temporaryUnavailableReason: {
          type: 'oauth_refresh_rate_limit',
          retryAfterSource: 'fallback',
        },
        errorReason: { type: 'oauth_refresh_failed' },
      }],
    });

    const account = manager.getStatus().accounts[0];
    assert.equal(account.status, 'active');
    assert.equal(account.rateLimitedUntil, null);
    assert.equal(account.unavailableReason, null);
  });

  it('does not restore quota, usage, or availability evidence from an older credential revision', () => {
    const manager = new AccountManager({
      accounts: [{
        id: 'acct_1',
        name: 'a@example.com',
        type: 'oauth',
        credentialRevision: 'revision-2',
      }],
      switchThreshold: 1,
      now: () => 1000,
    });

    manager.restoreState({
      version: 1,
      currentAccount: 'acct_1',
      accounts: [{
        id: 'acct_1',
        credentialRevision: 'revision-1',
        status: 'exhausted',
        quota: {
          unified5h: 1,
          unified5hReset: 3600000,
          unified7d: 0.9,
          unified7dReset: 7200000,
          weeklyScoped: [{
            key: 'fable',
            label: 'Fable',
            utilization: 1,
            resetAt: 7200000,
          }],
          tokensLimit: 1000,
          tokensRemaining: 0,
        },
        usage: {
          totalInputTokens: 100,
          totalOutputTokens: 50,
          totalRequests: 3,
          lastUsed: '2026-07-01T00:00:00.000Z',
        },
        rateLimitedUntil: new Date(3600000).toISOString(),
        temporaryUnavailableReason: { type: 'oauth_refresh_rate_limit' },
        errorReason: { type: 'oauth_refresh_failed' },
      }],
    });

    const account = manager.getStatus().accounts[0];
    assert.equal(account.status, 'active');
    assert.equal(account.rateLimitedUntil, null);
    assert.equal(account.unavailableReason, null);
    assert.deepEqual(account.quota, {
      unified5h: null,
      unified7d: null,
      unified5hReset: null,
      unified7dReset: null,
      weeklyScoped: [],
      unifiedStatus: null,
      tokensLimit: null,
      tokensRemaining: null,
      requestsLimit: null,
      requestsRemaining: null,
      resetsAt: null,
      usageUpdatedAt: null,
      usageSource: null,
    });
    assert.deepEqual(account.usage, {
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheReadTokens: 0,
      totalCacheCreation1hTokens: 0,
      totalCacheCreation5mTokens: 0,
      totalRequests: 0,
      lastUsed: null,
    });
  });

  it('does not restore quota or usage from a different account UUID with the same revision', () => {
    const original = new AccountManager({
      accounts: [{
        id: 'acct_1',
        type: 'oauth',
        accountUuid: 'uuid-1',
        credentialRevision: 'revision-1',
      }],
      now: () => 1000,
    });
    original.applyUsage('acct_1', {
      five_hour: { utilization: 1, resets_at: '2026-08-20T00:00:00.000Z' },
    });
    original.updateUsage('acct_1', { inputTokens: 100, outputTokens: 50 });
    const saved = original.exportState();
    assert.equal(saved.accounts[0].accountUuid, 'uuid-1');

    const restarted = new AccountManager({
      accounts: [{
        id: 'acct_1',
        type: 'oauth',
        accountUuid: 'uuid-2',
        credentialRevision: 'revision-1',
      }],
      now: () => 1000,
    });
    restarted.restoreState(saved);

    const account = restarted.getStatus().accounts[0];
    assert.equal(account.status, 'active');
    assert.equal(account.unavailableReason, null);
    assert.equal(account.quota.unified5h, null);
    assert.deepEqual(account.usage, {
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheReadTokens: 0,
      totalCacheCreation1hTokens: 0,
      totalCacheCreation5mTokens: 0,
      totalRequests: 0,
      lastUsed: null,
    });
  });

  it('does not restore availability evidence from legacy state without an account UUID', () => {
    const manager = new AccountManager({
      accounts: [{
        id: 'acct_1',
        type: 'oauth',
        accountUuid: 'uuid-current',
        credentialRevision: 'revision-1',
      }],
      now: () => 1000,
    });

    manager.restoreState({
      version: 1,
      currentAccount: 'acct_1',
      accounts: [{
        id: 'acct_1',
        credentialRevision: 'revision-1',
        status: 'ready',
        quota: {
          unified5h: 0.05,
          unified5hReset: 3600000,
          unified7d: 0.1,
          unified7dReset: 7200000,
        },
        usage: {
          totalInputTokens: 100,
          totalOutputTokens: 50,
          totalRequests: 3,
          lastUsed: '2026-07-01T00:00:00.000Z',
        },
      }],
    });

    const account = manager.getStatus().accounts[0];
    assert.equal(account.status, 'active');
    assert.equal(account.quota.unified5h, null);
    assert.equal(account.quota.unified7d, null);
    assert.equal(manager.switchTargetScore(manager.accounts[0]), null);
    assert.deepEqual(account.usage, {
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheReadTokens: 0,
      totalCacheCreation1hTokens: 0,
      totalCacheCreation5mTokens: 0,
      totalRequests: 0,
      lastUsed: null,
    });
  });

  it('reports precise unavailable reasons for quota, throttling, and errors', () => {
    const manager = new AccountManager({
      accounts: [
        { id: 'acct_1', name: 'a@example.com', type: 'oauth' },
        { id: 'acct_2', name: 'b@example.com', type: 'oauth' },
        { id: 'acct_3', name: 'c@example.com', type: 'oauth' },
      ],
      switchThreshold: 1,
      now: () => 1000,
    });

    manager.updateQuota('acct_1', {
      'anthropic-ratelimit-unified-5h-utilization': '1',
      'anthropic-ratelimit-unified-5h-reset': '10',
    });
    manager.markRateLimited('acct_2', 30);
    manager.markError('acct_3', 'authentication_error', 'OAuth token rejected');

    const status = manager.getStatus();

    assert.deepEqual(status.accounts[0].unavailableReason, {
      type: 'quota_exhausted',
      window: '5h',
      utilization: 1,
      resetAt: '1970-01-01T00:00:10.000Z',
    });
    assert.deepEqual(status.accounts[1].unavailableReason, {
      type: 'temporary_throttle',
      retryAt: '1970-01-01T00:00:31.000Z',
    });
    assert.deepEqual(status.accounts[2].unavailableReason, {
      type: 'authentication_error',
      message: 'OAuth token rejected',
      at: '1970-01-01T00:00:01.000Z',
    });
  });

  it('records quota exhaustion events once per quota window', () => {
    const manager = new AccountManager({
      accounts: [{ id: 'acct_1', name: 'a@example.com', type: 'oauth' }],
      switchThreshold: 1,
      now: () => 1000,
    });

    const headers = {
      'anthropic-ratelimit-unified-5h-utilization': '1',
      'anthropic-ratelimit-unified-5h-reset': '10',
    };
    manager.updateQuota('acct_1', headers);
    manager.getStatus();
    manager.updateQuota('acct_1', headers);

    const events = manager.getStatus().events.filter(event => event.type === 'quota-exhausted');
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].reason, {
      type: 'quota_exhausted',
      window: '5h',
      utilization: 1,
      resetAt: '1970-01-01T00:00:10.000Z',
    });
  });

  it('counts a new token stop behind a scoped weekly stop without counting reads or recovery', () => {
    let now = 1000;
    const manager = new AccountManager({
      accounts: [{ id: 'sample-a' }],
      switchThreshold: 1,
      now: () => now,
    });
    manager.applyUsage('sample-a', {
      scoped_weekly: [{ key: 'fable', utilization: 1, resets_at: '1970-01-01T00:00:10Z' }],
    });
    const { events } = manager.getStatus();
    assert.equal(events.filter(event => event.type === 'quota-exhausted').length, 1);
    const version = manager.accountStopVersion;
    manager.updateQuota('sample-a', {
      'anthropic-ratelimit-tokens-limit': '1000',
      'anthropic-ratelimit-tokens-remaining': '0',
      'anthropic-ratelimit-tokens-reset': '1970-01-01T00:00:20Z',
    });
    assert.equal(manager.accountStopVersion, version + 1);
    assert.deepEqual(manager.getStatus().events, events);
    assert.equal(manager.accountStopVersion, version + 1);

    now = 10_000;
    const status = manager.getStatus();
    assert.equal(status.accounts[0].unavailableReason.type, 'token_rate_limit_exhausted');
    assert.equal(manager.accountStopVersion, version + 1);
  });

  it('clears stale reset times from OAuth usage refresh payloads', () => {
    const manager = new AccountManager({
      accounts: [{ id: 'acct_1', name: 'a@example.com', type: 'oauth' }],
      now: () => 1000,
    });

    manager.updateQuota('acct_1', {
      'anthropic-ratelimit-unified-5h-utilization': '0.9',
      'anthropic-ratelimit-unified-5h-reset': '10',
    });
    manager.applyUsage('acct_1', {
      five_hour: { utilization: 0, resets_at: null },
    });

    const status = manager.getStatus();
    assert.equal(status.accounts[0].quota.unified5h, 0);
    assert.equal(status.accounts[0].quota.unified5hReset, null);
  });

  it('stores model-scoped weekly usage from OAuth usage refresh payloads', () => {
    const manager = new AccountManager({
      accounts: [{ id: 'acct_1', name: 'a@example.com', type: 'oauth' }],
      now: () => 1000,
    });

    manager.applyUsage('acct_1', {
      scoped_weekly: [
        {
          key: 'fable',
          label: 'Fable',
          utilization: 0.5,
          resets_at: '2026-07-07T00:00:00Z',
        },
      ],
    });

    const status = manager.getStatus();
    assert.deepEqual(status.accounts[0].quota.weeklyScoped, [
      {
        key: 'fable',
        label: 'Fable',
        utilization: 0.5,
        resetAt: Date.parse('2026-07-07T00:00:00Z'),
      },
    ]);
  });

  it('clears exhausted quota from a full empty OAuth usage snapshot', () => {
    const manager = new AccountManager({
      accounts: [{ id: 'acct_1', name: 'a@example.com', type: 'oauth' }],
      switchThreshold: 1,
      now: () => 1000,
    });

    manager.applyUsage('acct_1', {
      five_hour: { utilization: 1, resets_at: '2026-07-05T05:00:00Z' },
      seven_day: { utilization: 1, resets_at: '2026-07-07T00:00:00Z' },
      scoped_weekly: [{
        key: 'fable',
        label: 'Fable',
        utilization: 1,
        resets_at: '2026-07-07T00:00:00Z',
      }],
    });
    manager.applyUsage('acct_1', {
      five_hour: null,
      seven_day: null,
      scoped_weekly: [],
    });

    const account = manager.getStatus().accounts[0];
    assert.deepEqual([
      account.quota.unified5h,
      account.quota.unified5hReset,
      account.quota.unified7d,
      account.quota.unified7dReset,
      account.quota.weeklyScoped,
    ], [null, null, null, null, []]);
    assert.equal(account.unavailableReason, null);
  });

  function makeManagerWithFableExhaustedPrimary() {
    const manager = new AccountManager({
      accounts: [
        { id: 'acct_1', name: 'a@example.com', type: 'oauth' },
        { id: 'acct_2', name: 'b@example.com', type: 'oauth' },
      ],
      switchThreshold: 1,
      now: () => 1000,
    });

    manager.applyUsage('acct_1', {
      five_hour: { utilization: 0.2, resets_at: '2026-07-05T05:00:00Z' },
      seven_day: { utilization: 0.2, resets_at: '2026-07-07T00:00:00Z' },
      scoped_weekly: [
        {
          key: 'fable',
          label: 'Fable',
          utilization: 1,
          resets_at: '2026-07-07T00:00:00Z',
        },
      ],
    });
    manager.applyUsage('acct_2', {
      five_hour: { utilization: 0.4, resets_at: '2026-07-05T05:00:00Z' },
      seven_day: { utilization: 0.4, resets_at: '2026-07-07T00:00:00Z' },
    });

    return manager;
  }

  it('still reports the fable sub-cap exhaustion for status/monitoring regardless of the requested model', () => {
    const manager = makeManagerWithFableExhaustedPrimary();
    const exhausted = manager.getStatus().accounts[0];
    assert.equal(exhausted.status, 'exhausted');
    assert.deepEqual(exhausted.unavailableReason, {
      type: 'quota_exhausted',
      window: '7d Fable',
      claim: 'seven_day_fable',
      utilization: 1,
      resetAt: '2026-07-07T00:00:00.000Z',
    });
  });

  it('switches away from a fable-exhausted account for FABLE requests', () => {
    const manager = makeManagerWithFableExhaustedPrimary();
    const picked = manager.getActiveAccount('fable');
    assert.notEqual(picked.id, 'acct_1', 'fable request must skip the fable-exhausted account');
    assert.equal(picked.id, 'acct_2');
  });

  it('does not permanently move currentIndex for a model-scoped-only switch', () => {
    const manager = makeManagerWithFableExhaustedPrimary();

    const fablePicked = manager.getActiveAccount('fable');
    assert.equal(fablePicked.id, 'acct_2', 'the fable request is routed ad-hoc to acct_2');
    assert.equal(
      manager.getCurrentAccount().id,
      'acct_1',
      'a scoped-only exhaustion must not move currentIndex away from acct_1',
    );

    const sonnetPicked = manager.getActiveAccount(null);
    assert.equal(
      sonnetPicked.id,
      'acct_1',
      'a later non-fable request must still land on acct_1, not the fable ad-hoc target',
    );
  });

  it('keeps using a fable-exhausted account for NON-fable requests (opus/sonnet/haiku)', () => {
    const manager = makeManagerWithFableExhaustedPrimary();
    const picked = manager.getActiveAccount(null);
    assert.equal(picked.id, 'acct_1', 'non-fable request must still use the account');
  });

  it('treats an omitted model family the same as a non-fable request (default behavior)', () => {
    const manager = makeManagerWithFableExhaustedPrimary();
    // Calling with no argument at all must behave exactly like modelFamily = null,
    // i.e. a request whose model could not be identified is routed as non-Fable.
    const picked = manager.getActiveAccount();
    assert.equal(picked.id, 'acct_1', 'omitting modelFamily must default to non-fable (permissive) routing');
  });

  it('reports model-aware availability in the order each account can actually recover', () => {
    const now = Date.parse('2026-08-29T05:00:00.000Z');
    const manager = new AccountManager({
      accounts: [
        { id: 'acct_1', name: 'a@example.com', type: 'oauth' },
        { id: 'acct_2', name: 'b@example.com', type: 'oauth' },
        { id: 'acct_3', name: 'c@example.com', type: 'oauth' },
      ],
      switchThreshold: 1,
      now: () => now,
    });

    manager.applyUsage('acct_1', {
      five_hour: { utilization: 0.2, resets_at: '2026-08-29T10:00:00.000Z' },
      seven_day: { utilization: 0.2, resets_at: '2026-09-01T05:00:00.000Z' },
      scoped_weekly: [{
        key: 'fable',
        label: 'Fable',
        utilization: 1,
        resets_at: '2026-08-29T09:00:00.000Z',
      }],
    });
    manager.applyUsage('acct_2', {
      five_hour: { utilization: 1, resets_at: '2026-08-29T06:00:00.000Z' },
      seven_day: { utilization: 0.2, resets_at: '2026-09-01T05:00:00.000Z' },
      scoped_weekly: [{
        key: 'fable',
        label: 'Fable',
        utilization: 1,
        resets_at: '2026-08-29T08:00:00.000Z',
      }],
    });
    manager.applyUsage('acct_3', {
      five_hour: { utilization: 0.2, resets_at: '2026-08-29T10:00:00.000Z' },
      seven_day: { utilization: 1, resets_at: '2026-08-29T07:00:00.000Z' },
    });

    const status = manager.getStatus();
    assert.deepEqual(status.routingAvailability.other, [
      {
        account: 'acct_1',
        accountName: 'a@example.com',
        state: 'available',
        availableAt: null,
      },
      {
        account: 'acct_2',
        accountName: 'b@example.com',
        state: 'waiting',
        availableAt: '2026-08-29T06:00:00.000Z',
      },
      {
        account: 'acct_3',
        accountName: 'c@example.com',
        state: 'waiting',
        availableAt: '2026-08-29T07:00:00.000Z',
      },
    ]);
    assert.deepEqual(status.routingAvailability.fable, [
      {
        account: 'acct_3',
        accountName: 'c@example.com',
        state: 'waiting',
        availableAt: '2026-08-29T07:00:00.000Z',
      },
      {
        account: 'acct_2',
        accountName: 'b@example.com',
        state: 'waiting',
        availableAt: '2026-08-29T08:00:00.000Z',
      },
      {
        account: 'acct_1',
        accountName: 'a@example.com',
        state: 'waiting',
        availableAt: '2026-08-29T09:00:00.000Z',
      },
    ]);
  });

  // credential_error の期待だけを unknown → needs-login へ反転した
  // （認証失効は時間では回復しないので「不明」と言わない）。並び順は変えていない——
  // needs-login は unknown とまったく同じ順位で扱う。
  it('reports unknown / needs-login after timed candidates when reset evidence or credentials are unusable', () => {
    const now = Date.parse('2026-08-29T05:00:00.000Z');
    const manager = new AccountManager({
      accounts: [
        { id: 'missing_reset', name: 'missing@example.com', type: 'oauth' },
        { id: 'credential_error', name: 'error@example.com', type: 'oauth' },
        { id: 'cooldown', name: 'cooldown@example.com', type: 'oauth' },
      ],
      switchThreshold: 1,
      now: () => now,
    });
    manager.applyUsage('missing_reset', {
      five_hour: { utilization: 1 },
      seven_day: { utilization: 0.2, resets_at: '2026-09-01T05:00:00.000Z' },
    });
    for (const accountId of ['credential_error', 'cooldown']) {
      manager.applyUsage(accountId, {
        five_hour: { utilization: 0.2, resets_at: '2026-08-29T10:00:00.000Z' },
        seven_day: { utilization: 0.2, resets_at: '2026-09-01T05:00:00.000Z' },
      });
    }
    manager.markError('credential_error', 'oauth_refresh_failed', 'refresh failed');
    manager.markRateLimited('cooldown', 60 * 60);

    assert.deepEqual(manager.getStatus().routingAvailability.other, [
      {
        account: 'cooldown',
        accountName: 'cooldown@example.com',
        state: 'waiting',
        availableAt: '2026-08-29T06:00:00.000Z',
      },
      {
        account: 'missing_reset',
        accountName: 'missing@example.com',
        state: 'unknown',
        availableAt: null,
      },
      {
        account: 'credential_error',
        accountName: 'error@example.com',
        state: 'needs-login',
        availableAt: null,
      },
    ]);
  });

  // ---------------------------------------------------------------------------
  // 認証失効の口座だけを needs-login として報告する。
  // 他の error は現行どおり unknown のままであり、並び順も1つも動かさない。
  // ---------------------------------------------------------------------------
  it('reports needs-login only for an expired credential, never for another account error', () => {
    const now = Date.parse('2026-08-29T05:00:00.000Z');
    const build = (type, message) => {
      const manager = new AccountManager({
        accounts: [
          { id: 'acct_1', name: 'a@example.com', type: 'oauth' },
          { id: 'acct_2', name: 'b@example.com', type: 'oauth' },
        ],
        switchThreshold: 1,
        now: () => now,
      });
      for (const accountId of ['acct_1', 'acct_2']) {
        manager.applyUsage(accountId, {
          five_hour: { utilization: 0.2, resets_at: '2026-08-29T10:00:00.000Z' },
          seven_day: { utilization: 0.2, resets_at: '2026-09-01T05:00:00.000Z' },
        });
      }
      manager.markError('acct_1', type, message);
      return manager;
    };

    for (const type of ['oauth_refresh_failed', 'authentication_error']) {
      const status = build(type, 'OAuth token refresh failed').getStatus();
      for (const family of ['fable', 'other']) {
        const entry = status.routingAvailability[family].find(item => item.account === 'acct_1');
        assert.equal(entry.state, 'needs-login', `${type} / ${family}`);
        assert.equal(entry.availableAt, null, '回復見込み時刻は持たない（人が直すまで戻らない）');
      }
      assert.deepEqual(
        status.accounts[0].unavailableReason,
        { type, message: 'OAuth token refresh failed', at: '2026-08-29T05:00:00.000Z' },
        '台帳側の理由は、検出時刻が足された以外はそのまま（表示だけの変更である）',
      );
    }

    for (const type of ['account_error', 'upstream_error']) {
      const status = build(type, 'something else').getStatus();
      const entry = status.routingAvailability.other.find(item => item.account === 'acct_1');
      assert.equal(entry.state, 'unknown', `${type} は現行どおり unknown`);
    }
  });

  it('keeps the recovery order unchanged when an expired login sits next to an unknown one', () => {
    const now = Date.parse('2026-08-29T05:00:00.000Z');
    const manager = new AccountManager({
      accounts: [
        { id: 'first', name: 'first@example.com', type: 'oauth' },
        { id: 'second', name: 'second@example.com', type: 'oauth' },
      ],
      switchThreshold: 1,
      now: () => now,
    });
    manager.markError('first', 'account_error', 'plain error');
    manager.markError('second', 'oauth_refresh_failed', 'refresh failed');

    assert.deepEqual(
      manager.getStatus().routingAvailability.other.map(entry => [entry.account, entry.state]),
      [['first', 'unknown'], ['second', 'needs-login']],
      'needs-login は unknown と同じ順位なので、並びは登録順のまま動かない',
    );
  });

  it('rejects every model family when the common weekly/5h window is exhausted (not model-scoped)', () => {
    const manager = new AccountManager({
      accounts: [{ id: 'acct_1', name: 'a@example.com', type: 'oauth' }],
      switchThreshold: 1,
      now: () => 1000,
    });
    manager.applyUsage('acct_1', {
      five_hour: { utilization: 0.2, resets_at: '2026-07-05T05:00:00Z' },
      seven_day: { utilization: 1, resets_at: '2026-07-07T00:00:00Z' },
    });

    assert.equal(manager.isAvailable(manager.accounts[0], 'fable'), false, 'common quota exhaustion must block fable requests too');
    assert.equal(manager.isAvailable(manager.accounts[0], null), false, 'common quota exhaustion must block non-fable requests too');
    assert.equal(manager.getActiveAccount('fable'), null);
    assert.equal(manager.getActiveAccount(null), null);
  });

  it('CASE B: rejects every model family when a common token-rate-limit exhaustion is hidden behind a fable-scoped exhaustion', () => {
    const manager = new AccountManager({
      accounts: [{ id: 'acct_1', name: 'a@example.com', type: 'oauth' }],
      switchThreshold: 1,
      now: () => 1000,
    });
    // Unified 5h/7d have headroom. The Fable weekly sub-cap is exhausted AND,
    // independently, the common token rate limit is exhausted too.
    // `quotaUnavailableReason` would report the Fable-scoped reason first
    // (scoped windows are checked before tokens/requests) — a gate that only
    // looked at that single classified reason would incorrectly let a
    // non-fable request through even though the account has no token budget
    // left for anyone.
    manager.applyUsage('acct_1', {
      five_hour: { utilization: 0.2, resets_at: '2026-07-05T05:00:00Z' },
      seven_day: { utilization: 0.2, resets_at: '2026-07-07T00:00:00Z' },
      scoped_weekly: [{ key: 'fable', label: 'Fable', utilization: 1, resets_at: '2026-07-07T00:00:00Z' }],
    });
    manager.updateQuota('acct_1', {
      'anthropic-ratelimit-tokens-limit': '1000',
      'anthropic-ratelimit-tokens-remaining': '0',
    });

    assert.equal(manager.isAvailable(manager.accounts[0], 'fable'), false, 'token exhaustion must block fable requests too');
    assert.equal(manager.isAvailable(manager.accounts[0], null), false, 'token exhaustion must block non-fable requests too, even though the fable-scoped reason sorts first');
    assert.equal(manager.getActiveAccount('fable'), null);
    assert.equal(manager.getActiveAccount(null), null);
  });

  it('CASE C: rejects a fable request when the fable-scoped entry is not the first element of weeklyScoped', () => {
    const manager = new AccountManager({
      accounts: [{ id: 'acct_1', name: 'a@example.com', type: 'oauth' }],
      switchThreshold: 1,
      now: () => 1000,
    });
    // quotaUnavailableReason only ever returns the FIRST exhausted scoped
    // entry it finds; if an unrelated scoped cap comes first in the array, a
    // gate built on that single reason would never see the fable exhaustion
    // that follows it.
    manager.applyUsage('acct_1', {
      five_hour: { utilization: 0.2, resets_at: '2026-07-05T05:00:00Z' },
      seven_day: { utilization: 0.2, resets_at: '2026-07-07T00:00:00Z' },
      scoped_weekly: [
        { key: 'some_other_cap', label: 'Some Other Cap', utilization: 1, resets_at: '2026-07-07T00:00:00Z' },
        { key: 'fable', label: 'Fable', utilization: 1, resets_at: '2026-07-07T00:00:00Z' },
      ],
    });

    assert.equal(
      manager.isAvailable(manager.accounts[0], 'fable'),
      false,
      'a fable-scoped exhaustion must be found even when it is not the first weeklyScoped entry',
    );
    assert.equal(
      manager.isAvailable(manager.accounts[0], null),
      true,
      'an unrecognized scoped cap ahead of it must not gate a non-fable request',
    );
    assert.equal(manager.getActiveAccount('fable'), null);
    assert.equal(manager.getActiveAccount(null)?.id, 'acct_1');
  });

  it('m2: unavailableReasonForModelFamily reports the true common-quota reason to a non-matching-family request', () => {
    const manager = new AccountManager({
      accounts: [{ id: 'acct_1', name: 'a@example.com', type: 'oauth' }],
      switchThreshold: 1,
      now: () => 1000,
    });
    // Same fixture as CASE B: unified 5h/7d have headroom, the Fable weekly
    // sub-cap is exhausted, and the common token rate limit is exhausted too.
    manager.applyUsage('acct_1', {
      five_hour: { utilization: 0.2, resets_at: '2026-07-05T05:00:00Z' },
      seven_day: { utilization: 0.2, resets_at: '2026-07-07T00:00:00Z' },
      scoped_weekly: [{ key: 'fable', label: 'Fable', utilization: 1, resets_at: '2026-07-07T00:00:00Z' }],
    });
    manager.updateQuota('acct_1', {
      'anthropic-ratelimit-tokens-limit': '1000',
      'anthropic-ratelimit-tokens-remaining': '0',
    });
    const account = manager.accounts[0];

    const fableReason = manager.unavailableReasonForModelFamily(account, 'fable');
    assert.equal(fableReason.type, 'quota_exhausted');
    assert.equal(fableReason.window, '7d Fable');
    assert.equal(fableReason.claim, 'seven_day_fable');

    const nonFableReason = manager.unavailableReasonForModelFamily(account, null);
    assert.equal(
      nonFableReason.type,
      'token_rate_limit_exhausted',
      'a non-fable request must be told the true (token) reason, not the fable-scoped one',
    );
    assert.equal(nonFableReason.claim, undefined, 'the token-exhaustion reason must not carry a fable claim');

    // The unfiltered, family-agnostic reason (used for /internal/status) is
    // unaffected: it still reports whichever reason the existing priority
    // (5h -> 7d -> scoped -> tokens -> requests) surfaces first.
    assert.equal(manager.unavailableReason(account).window, '7d Fable');
  });

  it('reports quota exhaustion ahead of retry-after throttling', () => {
    const manager = new AccountManager({
      accounts: [{ id: 'acct_1', name: 'a@example.com', type: 'oauth' }],
      switchThreshold: 1,
      now: () => 1000,
    });

    manager.markRateLimited('acct_1', 60);
    manager.updateQuota('acct_1', {
      'anthropic-ratelimit-unified-5h-utilization': '1',
      'anthropic-ratelimit-unified-5h-reset': '10',
    });

    const account = manager.getStatus().accounts[0];
    assert.equal(account.status, 'exhausted');
    assert.equal(account.unavailableReason.type, 'quota_exhausted');
    assert.equal(account.unavailableReason.window, '5h');
  });

  it('keeps a credential refresh cooldown authoritative when a scoped quota reason hides it', () => {
    const manager = new AccountManager({
      accounts: [
        { id: 'cooldown', name: 'cooldown@example.com', type: 'oauth' },
        { id: 'quota', name: 'quota@example.com', type: 'oauth' },
      ],
      currentAccountId: 'cooldown',
      switchThreshold: 1,
      now: () => 1000,
    });
    manager.applyUsage('cooldown', {
      five_hour: { utilization: 0.2, resets_at: '2026-07-05T05:00:00Z' },
      seven_day: { utilization: 0.2, resets_at: '2026-07-07T00:00:00Z' },
      scoped_weekly: [{ key: 'fable', label: 'Fable', utilization: 1, resets_at: '2026-07-07T00:00:00Z' }],
    });
    manager.markCredentialRefreshDeferred('cooldown', 300, { retryAfterSource: 'fixed' });
    manager.updateQuota('quota', {
      'anthropic-ratelimit-unified-5h-utilization': '1',
      'anthropic-ratelimit-unified-5h-reset': '60',
    });

    const cooldown = manager.find('cooldown');
    assert.equal(manager.unavailableReason(cooldown).type, 'quota_exhausted');
    assert.equal(manager.hasCredentialRefreshCooldown(cooldown), true);
    assert.equal(manager.isAvailable(cooldown, null), false);
    assert.equal(manager.getActiveAccount(null), null);
    assert.equal(manager.getCurrentAccount().id, 'cooldown');
    assert.equal(manager.exhaustedFallbackScore(cooldown), null);

    const resume = manager.prepareResumeTarget();
    assert.equal(resume.account, 'quota');
    assert.equal(resume.reason, 'shortest-quota-reset');
  });

  it('restores persisted quota state for resume target selection after restart', () => {
    const now = Date.parse('2026-06-07T11:00:00Z');
    const accounts = [
      { id: 'current', name: 'current@example.com', type: 'oauth' },
      { id: 'ready', name: 'ready@example.com', type: 'oauth' },
    ];
    const manager = new AccountManager({
      accounts,
      currentAccountId: 'current',
      now: () => now,
    });
    manager.applyUsage('current', {
      five_hour: { utilization: 1, resets_at: '2026-06-07T14:00:00Z' },
      seven_day: { utilization: 0.2, resets_at: '2026-06-10T11:00:00Z' },
    });
    manager.applyUsage('ready', {
      five_hour: { utilization: 0.1, resets_at: '2026-06-07T13:00:00Z' },
      seven_day: { utilization: 0.3, resets_at: '2026-06-10T11:00:00Z' },
    });

    const restarted = new AccountManager({
      accounts,
      currentAccountId: 'current',
      now: () => now,
    });
    restarted.restoreState(manager.exportState());

    const target = restarted.prepareResumeTarget();

    assert.equal(target.action, 'ready');
    assert.equal(target.account, 'ready');
    assert.equal(target.switched, true);
    const status = restarted.getStatus();
    assert.equal(status.accounts[0].status, 'exhausted');
    assert.equal(status.accounts[1].status, 'active');
  });

  it('clears an excessive legacy OAuth refresh cooldown after restart', () => {
    const now = Date.parse('2026-07-12T12:00:00Z');
    const manager = new AccountManager({
      accounts: [{ id: 'acct_1', name: 'a@example.com', type: 'oauth' }],
      now: () => now,
    });

    manager.restoreState({
      version: 1,
      currentAccount: 'acct_1',
      accounts: [{
        id: 'acct_1',
        status: 'throttled',
        quota: {},
        usage: {},
        rateLimitedUntil: new Date(now + 45 * 60 * 1000).toISOString(),
        temporaryUnavailableReason: { type: 'oauth_refresh_rate_limit' },
        errorReason: { type: 'oauth_refresh_failed' },
      }],
    });

    const account = manager.getStatus().accounts[0];
    assert.equal(account.status, 'active');
    assert.equal(account.rateLimitedUntil, null);
    assert.equal(account.unavailableReason, null);
  });

  it('preserves a fallback OAuth refresh cooldown up to fifteen minutes after restart', () => {
    const now = Date.parse('2026-07-12T12:00:00Z');
    const manager = new AccountManager({
      accounts: [{ id: 'acct_1', name: 'a@example.com', type: 'oauth' }],
      now: () => now,
    });

    manager.restoreState({
      version: 1,
      currentAccount: 'acct_1',
      accounts: [{
        id: 'acct_1',
        status: 'throttled',
        quota: {},
        usage: {},
        rateLimitedUntil: new Date(now + 15 * 60 * 1000).toISOString(),
        temporaryUnavailableReason: {
          type: 'oauth_refresh_rate_limit',
          retryAfterSource: 'fallback',
        },
        errorReason: null,
      }],
    });

    const account = manager.getStatus().accounts[0];
    assert.equal(account.status, 'throttled');
    assert.equal(account.rateLimitedUntil, '2026-07-12T12:15:00.000Z');
    assert.deepEqual(account.unavailableReason, {
      type: 'oauth_refresh_rate_limit',
      retryAfterSource: 'fallback',
      retryAt: '2026-07-12T12:15:00.000Z',
    });
  });

  it('clears a fallback OAuth refresh cooldown over fifteen minutes after restart', () => {
    const now = Date.parse('2026-07-12T12:00:00Z');
    const manager = new AccountManager({
      accounts: [{ id: 'acct_1', name: 'a@example.com', type: 'oauth' }],
      now: () => now,
    });

    manager.restoreState({
      version: 1,
      currentAccount: 'acct_1',
      accounts: [{
        id: 'acct_1',
        status: 'throttled',
        quota: {},
        usage: {},
        rateLimitedUntil: new Date(now + 16 * 60 * 1000).toISOString(),
        temporaryUnavailableReason: {
          type: 'oauth_refresh_rate_limit',
          retryAfterSource: 'fallback',
        },
        errorReason: null,
      }],
    });

    const account = manager.getStatus().accounts[0];
    assert.equal(account.status, 'active');
    assert.equal(account.rateLimitedUntil, null);
    assert.equal(account.unavailableReason, null);
  });

  it('preserves a fixed local OAuth refresh retry up to one hour after restart', () => {
    const now = Date.parse('2026-07-12T12:00:00Z');
    const manager = new AccountManager({
      accounts: [{ id: 'acct_1', name: 'a@example.com', type: 'oauth' }],
      now: () => now,
    });

    manager.restoreState({
      version: 1,
      currentAccount: 'acct_1',
      accounts: [{
        id: 'acct_1',
        status: 'throttled',
        quota: {},
        usage: {},
        rateLimitedUntil: new Date(now + 60 * 60 * 1000).toISOString(),
        temporaryUnavailableReason: {
          type: 'oauth_refresh_retry',
          retryAfterSource: 'fixed',
        },
        errorReason: null,
      }],
    });

    const account = manager.getStatus().accounts[0];
    assert.equal(account.status, 'throttled');
    assert.equal(account.rateLimitedUntil, '2026-07-12T13:00:00.000Z');
    assert.equal(account.unavailableReason.type, 'oauth_refresh_retry');
    assert.equal(account.unavailableReason.retryAfterSource, 'fixed');
  });

  it('clears a fixed local OAuth refresh retry over one hour after restart', () => {
    const now = Date.parse('2026-07-12T12:00:00Z');
    const manager = new AccountManager({
      accounts: [{ id: 'acct_1', name: 'a@example.com', type: 'oauth' }],
      now: () => now,
    });

    manager.restoreState({
      version: 1,
      currentAccount: 'acct_1',
      accounts: [{
        id: 'acct_1',
        status: 'throttled',
        quota: {},
        usage: {},
        rateLimitedUntil: new Date(now + 61 * 60 * 1000).toISOString(),
        temporaryUnavailableReason: {
          type: 'oauth_refresh_retry',
          retryAfterSource: 'fixed',
        },
        errorReason: null,
      }],
    });

    const account = manager.getStatus().accounts[0];
    assert.equal(account.status, 'active');
    assert.equal(account.rateLimitedUntil, null);
    assert.equal(account.unavailableReason, null);
  });

  it('preserves a long provider Retry-After after restart', () => {
    const now = Date.parse('2026-07-12T12:00:00Z');
    const manager = new AccountManager({
      accounts: [{ id: 'acct_1', name: 'a@example.com', type: 'oauth' }],
      now: () => now,
    });

    manager.restoreState({
      version: 1,
      currentAccount: 'acct_1',
      accounts: [{
        id: 'acct_1',
        status: 'throttled',
        quota: {},
        usage: {},
        rateLimitedUntil: new Date(now + 2 * 60 * 60 * 1000).toISOString(),
        temporaryUnavailableReason: {
          type: 'oauth_refresh_rate_limit',
          retryAfterSource: 'provider',
        },
        errorReason: null,
      }],
    });

    const account = manager.getStatus().accounts[0];
    assert.equal(account.status, 'throttled');
    assert.equal(account.unavailableReason.retryAfterSource, 'provider');
    assert.equal(account.unavailableReason.retryAt, '2026-07-12T14:00:00.000Z');
  });

  it('clears an excessive persisted provider Retry-After after restart', () => {
    const now = Date.parse('2026-07-12T12:00:00Z');
    const manager = new AccountManager({
      accounts: [{ id: 'acct_1', name: 'a@example.com', type: 'oauth' }],
      now: () => now,
    });

    manager.restoreState({
      version: 1,
      currentAccount: 'acct_1',
      accounts: [{
        id: 'acct_1',
        status: 'throttled',
        quota: {},
        usage: {},
        rateLimitedUntil: new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString(),
        temporaryUnavailableReason: {
          type: 'oauth_refresh_rate_limit',
          retryAfterSource: 'provider',
        },
        errorReason: null,
      }],
    });

    const account = manager.getStatus().accounts[0];
    assert.equal(account.status, 'active');
    assert.equal(account.rateLimitedUntil, null);
    assert.equal(account.unavailableReason, null);
  });
});

// ---------------------------------------------------------------------------
// 認証失敗の原因コードと検出時刻の保持
//
// 「認証が切れている」だけでは、いつ・何が原因で落ちたのかが分からず、
// 再ログインすべきかどうかを人が判断できない。markError に details を足して
// 原因コード（cause）と検出時刻（at）を台帳へ残し、再起動を挟んでも失わない。
// ---------------------------------------------------------------------------
describe('認証失敗の原因コードと検出時刻 (c)', () => {
  const buildManager = (now) => new AccountManager({
    accounts: [{ id: 'acct_1', name: 'a@example.com', type: 'oauth' }],
    now,
  });

  it('keeps an explicitly detected time instead of overwriting it with the store time', () => {
    const detectedAt = '2026-09-15T01:00:00.000Z';
    const manager = buildManager(() => Date.parse('2026-09-15T01:05:00.000Z'));

    manager.markError('acct_1', 'oauth_refresh_failed', 'OAuth token refresh failed', {
      cause: 'NATIVE_REFRESH_REAUTH_REQUIRED',
      at: detectedAt,
    });

    assert.deepEqual(manager.getStatus().accounts[0].unavailableReason, {
      type: 'oauth_refresh_failed',
      message: 'OAuth token refresh failed',
      cause: 'NATIVE_REFRESH_REAUTH_REQUIRED',
      at: detectedAt,
    }, '保存が5分遅れても、記録されるのは検出した時刻のほう');
  });

  it('accepts the detected time as epoch milliseconds too', () => {
    const manager = buildManager(() => Date.parse('2026-09-15T01:05:00.000Z'));

    manager.markError('acct_1', 'oauth_refresh_failed', 'OAuth token refresh failed', {
      cause: 'http-401',
      at: Date.parse('2026-09-15T01:00:00.000Z'),
    });

    assert.equal(
      manager.getStatus().accounts[0].unavailableReason.at,
      '2026-09-15T01:00:00.000Z',
    );
  });

  it('still records the store time when no detected time is given', () => {
    const manager = buildManager(() => Date.parse('2026-09-15T01:05:00.000Z'));

    manager.markError('acct_1', 'oauth_refresh_failed', 'OAuth token refresh failed', {
      cause: 'NATIVE_REFRESH_OUTCOME_UNKNOWN',
    });

    assert.equal(
      manager.getStatus().accounts[0].unavailableReason.at,
      '2026-09-15T01:05:00.000Z',
    );
  });

  it('leaves an unparsable detected time to the clock rather than persisting it', () => {
    const manager = buildManager(() => Date.parse('2026-09-15T01:05:00.000Z'));

    manager.markError('acct_1', 'oauth_refresh_failed', 'OAuth token refresh failed', {
      cause: 'http-401',
      at: 'not a timestamp',
    });

    assert.equal(
      manager.getStatus().accounts[0].unavailableReason.at,
      '2026-09-15T01:05:00.000Z',
    );
  });

  it('keeps the three-argument call working exactly as before', () => {
    const manager = buildManager(() => 1000);

    manager.markError('acct_1', 'oauth_refresh_failed', 'OAuth token refresh failed');

    const reason = manager.getStatus().accounts[0].unavailableReason;
    assert.equal(manager.getStatus().accounts[0].status, 'error');
    assert.equal(reason.type, 'oauth_refresh_failed');
    assert.equal(reason.message, 'OAuth token refresh failed');
    assert.equal('cause' in reason, false, '原因が分からないときに cause を捏造しない');
    assert.equal(reason.at, '1970-01-01T00:00:01.000Z');
  });

  it('carries the cause and detected time through save and reload', () => {
    const detectedAt = '2026-09-15T01:00:00.000Z';
    const saved = buildManager(() => Date.parse('2026-09-15T01:00:00.000Z'));
    saved.markError('acct_1', 'oauth_refresh_failed', 'OAuth token refresh failed', {
      cause: 'NATIVE_REFRESH_REAUTH_REQUIRED',
      at: detectedAt,
    });

    const restored = buildManager(() => Date.parse('2026-09-15T09:00:00.000Z'));
    restored.restoreState(saved.exportState());

    const reason = restored.getStatus().accounts[0].unavailableReason;
    assert.equal(restored.getStatus().accounts[0].status, 'error');
    assert.equal(reason.cause, 'NATIVE_REFRESH_REAUTH_REQUIRED');
    assert.equal(reason.at, detectedAt, '再起動しても検出時刻は起動時刻に置き換わらない');
  });

  it('restores a state file written before the cause and detected time existed', () => {
    const manager = buildManager(() => Date.parse('2026-09-15T09:00:00.000Z'));

    manager.restoreState({
      version: 1,
      currentAccount: 'acct_1',
      accounts: [{
        id: 'acct_1',
        status: 'error',
        quota: {},
        usage: {},
        rateLimitedUntil: null,
        temporaryUnavailableReason: null,
        errorReason: { type: 'oauth_refresh_failed', message: 'OAuth token refresh failed' },
      }],
    });

    const account = manager.getStatus().accounts[0];
    assert.equal(account.status, 'error');
    assert.deepEqual(account.unavailableReason, {
      type: 'oauth_refresh_failed',
      message: 'OAuth token refresh failed',
    }, '旧形式は欠けたまま読めればよい。無い検出時刻を後から作らない');
  });

  it('drops the cause and detected time when the credential identity changes', () => {
    const manager = new AccountManager({
      accounts: [{
        id: 'acct_1',
        name: 'a@example.com',
        type: 'oauth',
        credentialRevision: 'revision-2',
      }],
      now: () => Date.parse('2026-09-15T09:00:00.000Z'),
    });

    manager.restoreState({
      version: 1,
      currentAccount: 'acct_1',
      accounts: [{
        id: 'acct_1',
        credentialRevision: 'revision-1',
        status: 'error',
        quota: {},
        usage: {},
        rateLimitedUntil: null,
        temporaryUnavailableReason: null,
        errorReason: {
          type: 'oauth_refresh_failed',
          message: 'OAuth token refresh failed',
          cause: 'NATIVE_REFRESH_REAUTH_REQUIRED',
          at: '2026-09-15T01:00:00.000Z',
        },
      }],
    });

    assert.equal(manager.accounts[0].errorReason, null, '別の資格情報の失敗理由を持ち越さない');
    assert.equal(manager.getStatus().accounts[0].unavailableReason, null);
  });

  it('drops the cause and detected time once the account authenticates again', () => {
    const manager = buildManager(() => Date.parse('2026-09-15T01:00:00.000Z'));
    manager.markError('acct_1', 'oauth_refresh_failed', 'OAuth token refresh failed', {
      cause: 'NATIVE_REFRESH_REAUTH_REQUIRED',
      at: '2026-09-15T01:00:00.000Z',
    });

    manager.applyUsage('acct_1', {
      five_hour: { utilization: 0.1, resets_at: null },
      seven_day: { utilization: 0.2, resets_at: null },
    });

    assert.equal(manager.accounts[0].errorReason, null);
    assert.equal(manager.getStatus().accounts[0].unavailableReason, null);
  });
});

// ---------------------------------------------------------------------------
// 人が再ログインするまで戻らない失効
//
// 固定セッションの予約は、結び付け先がこの状態なら結び付けそのものを移す。
// 再ログインを待たずに戻りうる失敗（上流の 401・結果が分からない更新・5xx・資格情報の
// 更新の待ち）では偽を返し、結び付けはその要求の間だけ迂回する従来の扱いのまま残す。
// ---------------------------------------------------------------------------
describe('requiresRelogin', () => {
  const buildManager = () => new AccountManager({
    accounts: [{ id: 'acct_1', name: 'a@example.com', type: 'oauth' }],
    now: () => Date.parse('2026-09-15T01:00:00.000Z'),
  });

  it('is true only for a refresh failure whose cause is NATIVE_REFRESH_REAUTH_REQUIRED or invalid_grant', () => {
    for (const cause of ['NATIVE_REFRESH_REAUTH_REQUIRED', 'invalid_grant']) {
      const manager = buildManager();
      manager.markError('acct_1', 'oauth_refresh_failed', 'OAuth token refresh failed', { cause });

      assert.equal(requiresRelogin(manager.accounts[0]), true, cause);
    }
  });

  it('is false for an upstream 401, an unknown refresh outcome, a 5xx, a refresh cooldown and a healthy account', () => {
    const cases = [
      ['healthy', () => {}],
      ['authentication_error', manager => manager.markError('acct_1', 'authentication_error', 'OAuth token rejected')],
      // 種類が違えば、cause が同じでも再ログインが要る失効とは読まない。
      ['authentication_error with a re-login cause', manager => manager.markError(
        'acct_1', 'authentication_error', 'OAuth token rejected', { cause: 'NATIVE_REFRESH_REAUTH_REQUIRED' },
      )],
      ['NATIVE_REFRESH_OUTCOME_UNKNOWN', manager => manager.markError(
        'acct_1', 'oauth_refresh_failed', 'OAuth token refresh failed', { cause: 'NATIVE_REFRESH_OUTCOME_UNKNOWN' },
      )],
      ['http-401', manager => manager.markError(
        'acct_1', 'oauth_refresh_failed', 'OAuth token refresh failed', { cause: 'http-401' },
      )],
      ['http-500', manager => manager.markError(
        'acct_1', 'oauth_refresh_failed', 'OAuth token refresh failed', { cause: 'http-500' },
      )],
      ['http-503', manager => manager.markError(
        'acct_1', 'oauth_refresh_failed', 'OAuth token refresh failed', { cause: 'http-503' },
      )],
      ['refresh failure without a cause', manager => manager.markError(
        'acct_1', 'oauth_refresh_failed', 'OAuth token refresh failed',
      )],
      ['refresh rate limit cooldown', manager => manager.markCredentialRefreshRateLimited('acct_1', 120)],
      ['refresh retry cooldown', manager => manager.markCredentialRefreshDeferred('acct_1', 120)],
    ];
    for (const [label, apply] of cases) {
      const manager = buildManager();
      apply(manager);

      assert.equal(requiresRelogin(manager.accounts[0]), false, label);
    }
    assert.equal(requiresRelogin(null), false, 'null');
    assert.equal(requiresRelogin(undefined), false, 'undefined');
  });
});

describe('account_switch log line', () => {
  function collectingLogger() {
    const logger = line => logger.lines.push(line);
    logger.lines = [];
    return logger;
  }

  function switchLines(logger) {
    return logger.lines.filter(line => line.includes(' account_switch '));
  }

  it('writes one account_switch line for a proactive weekly-reset switch', () => {
    const logger = collectingLogger();
    const manager = new AccountManager({
      accounts: [
        { id: 'current', name: 'current@example.com', type: 'oauth' },
        { id: 'soon-weekly', name: 'soon@example.com', type: 'oauth' },
      ],
      currentAccountId: 'current',
      switchThreshold: 1,
      now: () => 1000,
      logger,
    });
    manager.updateQuota('current', {
      'anthropic-ratelimit-unified-5h-utilization': '0.12',
      'anthropic-ratelimit-unified-7d-utilization': '0.30',
      'anthropic-ratelimit-unified-7d-reset': '500000',
    });
    manager.updateQuota('soon-weekly', {
      'anthropic-ratelimit-unified-5h-utilization': '0.33',
      'anthropic-ratelimit-unified-7d-utilization': '0.07',
      'anthropic-ratelimit-unified-7d-reset': '100',
    });

    manager.rebalanceActiveAccount();

    assert.deepEqual(switchLines(logger), [
      '1970-01-01T00:00:01.000Z account_switch from=current to=soon-weekly reason=weekly-reset-priority trigger=usage-refresh',
    ]);
  });

  it('writes one account_switch line when the usage refresh finds the current account unusable', () => {
    const logger = collectingLogger();
    const manager = new AccountManager({
      accounts: [
        { id: 'current', name: 'current@example.com', type: 'oauth' },
        { id: 'available', name: 'available@example.com', type: 'oauth' },
      ],
      currentAccountId: 'current',
      switchThreshold: 1,
      now: () => 1000,
      logger,
    });
    manager.updateQuota('current', {
      'anthropic-ratelimit-unified-5h-utilization': '1',
      'anthropic-ratelimit-unified-5h-reset': '20',
    });
    manager.updateQuota('available', {
      'anthropic-ratelimit-unified-5h-utilization': '0.1',
      'anthropic-ratelimit-unified-7d-utilization': '0.2',
    });

    manager.rebalanceActiveAccount();

    assert.deepEqual(switchLines(logger), [
      '1970-01-01T00:00:01.000Z account_switch from=current to=available reason=quota-threshold trigger=usage-refresh',
    ]);
  });

  it('keeps whitespace in account ids from splitting the account_switch fields', () => {
    const logger = collectingLogger();
    const manager = new AccountManager({
      accounts: [
        { id: 'acct one', name: 'one@example.com', type: 'oauth' },
        { id: 'acct two', name: 'two@example.com', type: 'oauth' },
      ],
      currentAccountId: 'acct one',
      switchThreshold: 1,
      now: () => 1000,
      logger,
    });
    manager.updateQuota('acct one', {
      'anthropic-ratelimit-unified-5h-utilization': '1',
      'anthropic-ratelimit-unified-5h-reset': '20',
    });
    manager.updateQuota('acct two', {
      'anthropic-ratelimit-unified-5h-utilization': '0.1',
      'anthropic-ratelimit-unified-7d-utilization': '0.2',
    });

    manager.rebalanceActiveAccount();

    const lines = switchLines(logger);
    assert.equal(lines.length, 1);
    const tokens = lines[0].split(' ');
    assert.deepEqual(
      tokens.filter(token => token.startsWith('from=') || token.startsWith('to=')),
      ['from=acct_one', 'to=acct_two'],
    );
    assert.deepEqual(tokens.slice(1), [
      'account_switch',
      'from=acct_one',
      'to=acct_two',
      'reason=quota-threshold',
      'trigger=usage-refresh',
    ]);
  });

  it('writes one account_switch line for a reactive 429', () => {
    const logger = collectingLogger();
    const manager = new AccountManager({
      accounts: [
        { id: 'current', name: 'current@example.com', type: 'oauth' },
        { id: 'lower-usage', name: 'lower@example.com', type: 'oauth' },
      ],
      currentAccountId: 'current',
      switchThreshold: 1,
      now: () => 1000,
      logger,
    });
    manager.updateQuota('current', {
      'anthropic-ratelimit-unified-5h-utilization': '0.40',
      'anthropic-ratelimit-unified-7d-utilization': '0.45',
    });
    manager.updateQuota('lower-usage', {
      'anthropic-ratelimit-unified-5h-utilization': '0.05',
      'anthropic-ratelimit-unified-7d-utilization': '0.02',
    });
    const reactiveSelection = manager.bestAvailableSwitchCandidate({ excludeCurrent: false });

    manager.switchToCandidate(reactiveSelection, 'quota-threshold', '429');

    assert.deepEqual(switchLines(logger), [
      '1970-01-01T00:00:01.000Z account_switch from=current to=lower-usage reason=quota-threshold trigger=429',
    ]);
  });

  it('writes one account_switch line when a request finds the current account unusable', () => {
    const logger = collectingLogger();
    const manager = new AccountManager({
      accounts: [
        { id: 'current', name: 'current@example.com', type: 'oauth' },
        { id: 'available', name: 'available@example.com', type: 'oauth' },
      ],
      currentAccountId: 'current',
      switchThreshold: 1,
      now: () => 1000,
      logger,
    });
    manager.updateQuota('current', {
      'anthropic-ratelimit-unified-5h-utilization': '1',
      'anthropic-ratelimit-unified-5h-reset': '20',
    });
    manager.updateQuota('available', {
      'anthropic-ratelimit-unified-5h-utilization': '0.1',
      'anthropic-ratelimit-unified-7d-utilization': '0.2',
    });

    manager.getActiveAccount(null, { trigger: 'request' });

    assert.deepEqual(switchLines(logger), [
      '1970-01-01T00:00:01.000Z account_switch from=current to=available reason=quota-threshold trigger=request',
    ]);
  });

  it('writes one account_switch line when the exhausted response picks the shortest reset', () => {
    const logger = collectingLogger();
    const manager = new AccountManager({
      accounts: [
        { id: 'weekly-a', name: 'weekly-a@example.com', type: 'oauth' },
        { id: 'dev', name: 'dev@example.com', type: 'oauth' },
        { id: 'weekly-b', name: 'weekly-b@example.com', type: 'oauth' },
      ],
      switchThreshold: 1,
      now: () => 1000,
      logger,
    });
    manager.updateQuota('weekly-a', {
      'anthropic-ratelimit-unified-7d-utilization': '1',
      'anthropic-ratelimit-unified-7d-reset': '100',
    });
    manager.updateQuota('dev', {
      'anthropic-ratelimit-unified-5h-utilization': '1',
      'anthropic-ratelimit-unified-5h-reset': '10',
    });
    manager.updateQuota('weekly-b', {
      'anthropic-ratelimit-unified-7d-utilization': '1',
      'anthropic-ratelimit-unified-7d-reset': '50',
    });

    manager.selectBestExhaustedFallback({ trigger: 'request' });

    assert.deepEqual(switchLines(logger), [
      '1970-01-01T00:00:01.000Z account_switch from=weekly-a to=dev reason=shortest-quota-reset trigger=request',
    ]);
  });

  it('writes one account_switch line for a manual switch', () => {
    const logger = collectingLogger();
    const manager = new AccountManager({
      accounts: [
        { id: 'acct_1', name: 'a@example.com', type: 'oauth' },
        { id: 'acct_2', name: 'b@example.com', type: 'oauth' },
      ],
      switchThreshold: 1,
      now: () => 1000,
      logger,
    });

    manager.switchTo('acct_2');

    assert.deepEqual(switchLines(logger), [
      '1970-01-01T00:00:01.000Z account_switch from=acct_1 to=acct_2 reason=manual trigger=manual',
    ]);
  });

  it('writes one account_switch line for prepare-resume', () => {
    const logger = collectingLogger();
    const manager = new AccountManager({
      accounts: [
        { id: 'current', name: 'current@example.com', type: 'oauth' },
        { id: 'available', name: 'available@example.com', type: 'oauth' },
      ],
      switchThreshold: 1,
      now: () => 1000,
      logger,
    });
    manager.updateQuota('current', {
      'anthropic-ratelimit-unified-5h-utilization': '1',
      'anthropic-ratelimit-unified-5h-reset': '20',
    });
    manager.updateQuota('available', {
      'anthropic-ratelimit-unified-5h-utilization': '0.1',
      'anthropic-ratelimit-unified-7d-utilization': '0.2',
    });

    manager.prepareResumeTarget();

    assert.deepEqual(switchLines(logger), [
      '1970-01-01T00:00:01.000Z account_switch from=current to=available reason=resume-ready trigger=prepare-resume',
    ]);
  });

  it('writes one account_switch line for prepare-resume when every account is exhausted', () => {
    const logger = collectingLogger();
    const manager = new AccountManager({
      accounts: [
        { id: 'weekly-a', name: 'weekly-a@example.com', type: 'oauth' },
        { id: 'dev', name: 'dev@example.com', type: 'oauth' },
        { id: 'weekly-b', name: 'weekly-b@example.com', type: 'oauth' },
      ],
      switchThreshold: 1,
      now: () => 1000,
      logger,
    });
    manager.updateQuota('weekly-a', {
      'anthropic-ratelimit-unified-7d-utilization': '1',
      'anthropic-ratelimit-unified-7d-reset': '100',
    });
    manager.updateQuota('dev', {
      'anthropic-ratelimit-unified-5h-utilization': '1',
      'anthropic-ratelimit-unified-5h-reset': '10',
    });
    manager.updateQuota('weekly-b', {
      'anthropic-ratelimit-unified-7d-utilization': '1',
      'anthropic-ratelimit-unified-7d-reset': '50',
    });

    manager.prepareResumeTarget();

    assert.deepEqual(switchLines(logger), [
      '1970-01-01T00:00:01.000Z account_switch from=weekly-a to=dev reason=shortest-quota-reset trigger=prepare-resume',
    ]);
  });

  it('writes one account_switch line when a reload swaps the account at the unchanged index', () => {
    const logger = collectingLogger();
    const manager = new AccountManager({
      accounts: [
        { id: 'acct_a', name: 'a@example.com', type: 'oauth' },
        { id: 'acct_b', name: 'b@example.com', type: 'oauth' },
        { id: 'acct_c', name: 'c@example.com', type: 'oauth' },
      ],
      currentAccountId: 'acct_b',
      switchThreshold: 1,
      now: () => 1000,
      logger,
    });

    manager.replaceAccounts([
      { id: 'acct_a', name: 'a@example.com', type: 'oauth' },
      { id: 'acct_c', name: 'c@example.com', type: 'oauth' },
    ]);

    assert.equal(manager.currentIndex, 1);
    assert.deepEqual(switchLines(logger), [
      '1970-01-01T00:00:01.000Z account_switch from=acct_b to=acct_c reason=accounts-replaced trigger=reload',
    ]);
  });

  it('writes nothing when the reactive selection is the current account', () => {
    const logger = collectingLogger();
    const manager = new AccountManager({
      accounts: [
        { id: 'current', name: 'current@example.com', type: 'oauth' },
        { id: 'higher-usage', name: 'higher@example.com', type: 'oauth' },
      ],
      currentAccountId: 'current',
      switchThreshold: 1,
      now: () => 1000,
      logger,
    });
    manager.updateQuota('current', {
      'anthropic-ratelimit-unified-5h-utilization': '0.05',
      'anthropic-ratelimit-unified-7d-utilization': '0.02',
    });
    manager.updateQuota('higher-usage', {
      'anthropic-ratelimit-unified-5h-utilization': '0.40',
      'anthropic-ratelimit-unified-7d-utilization': '0.45',
    });
    const reactiveSelection = manager.bestAvailableSwitchCandidate({ excludeCurrent: false });
    assert.equal(reactiveSelection.account.id, 'current');

    manager.switchToCandidate(reactiveSelection, 'quota-threshold', '429');

    assert.deepEqual(switchLines(logger), []);
    assert.equal(manager.getStatus().events[0].type, 'auto-switch');
  });

  it('writes nothing when a reload keeps the current account', () => {
    const logger = collectingLogger();
    const manager = new AccountManager({
      accounts: [
        { id: 'acct_a', name: 'a@example.com', type: 'oauth' },
        { id: 'acct_b', name: 'b@example.com', type: 'oauth' },
      ],
      currentAccountId: 'acct_b',
      switchThreshold: 1,
      now: () => 1000,
      logger,
    });

    manager.replaceAccounts([
      { id: 'acct_a', name: 'a@example.com', type: 'oauth' },
      { id: 'acct_b', name: 'b@example.com', type: 'oauth' },
    ]);

    assert.deepEqual(switchLines(logger), []);
    assert.equal(manager.getStatus().events[0].type, 'reload');
  });

  it('defaults trigger to unknown when a caller does not pass one', () => {
    const logger = collectingLogger();
    const manager = new AccountManager({
      accounts: [
        { id: 'current', name: 'current@example.com', type: 'oauth' },
        { id: 'available', name: 'available@example.com', type: 'oauth' },
      ],
      currentAccountId: 'current',
      switchThreshold: 1,
      now: () => 1000,
      logger,
    });
    manager.updateQuota('current', {
      'anthropic-ratelimit-unified-5h-utilization': '1',
      'anthropic-ratelimit-unified-5h-reset': '20',
    });
    manager.updateQuota('available', {
      'anthropic-ratelimit-unified-5h-utilization': '0.1',
      'anthropic-ratelimit-unified-7d-utilization': '0.2',
    });

    manager.getActiveAccount();

    assert.deepEqual(switchLines(logger), [
      '1970-01-01T00:00:01.000Z account_switch from=current to=available reason=quota-threshold trigger=unknown',
    ]);
  });

  it('normalizes an unrecognised trigger to unknown instead of throwing', () => {
    const logger = collectingLogger();
    const manager = new AccountManager({
      accounts: [
        { id: 'current', name: 'current@example.com', type: 'oauth' },
        { id: 'available', name: 'available@example.com', type: 'oauth' },
      ],
      currentAccountId: 'current',
      switchThreshold: 1,
      now: () => 1000,
      logger,
    });
    manager.updateQuota('current', {
      'anthropic-ratelimit-unified-5h-utilization': '1',
      'anthropic-ratelimit-unified-5h-reset': '20',
    });
    manager.updateQuota('available', {
      'anthropic-ratelimit-unified-5h-utilization': '0.1',
      'anthropic-ratelimit-unified-7d-utilization': '0.2',
    });

    assert.doesNotThrow(() => manager.getActiveAccount(null, { trigger: 'bogus' }));

    assert.deepEqual(switchLines(logger), [
      '1970-01-01T00:00:01.000Z account_switch from=current to=available reason=quota-threshold trigger=unknown',
    ]);
  });
});

describe('familyQuotaExhaustedOnly / isCommonQuotaExhausted', () => {
  const NOW = Date.parse('2026-06-04T09:00:00.000Z');
  const FABLE_RESET = '2026-06-06T09:00:00.000Z';
  const LATER = '2026-06-08T09:00:00.000Z';

  function makeManager(ids = ['acct_1']) {
    return new AccountManager({
      accounts: ids.map(id => ({ id, name: `${id}@example.com`, type: 'oauth' })),
      switchThreshold: 1,
      now: () => NOW,
    });
  }

  function fableSubCapOnly(manager, id) {
    manager.applyUsage(id, {
      five_hour: { utilization: 0.2, resets_at: LATER },
      seven_day: { utilization: 0.3, resets_at: LATER },
      scoped_weekly: [{ key: 'fable', label: 'Fable', utilization: 1, resets_at: FABLE_RESET }],
    });
    return manager.find(id);
  }

  it('is true only for a model-scoped exhaustion', () => {
    const manager = makeManager(['acct_1', 'healthy']);
    const scoped = fableSubCapOnly(manager, 'acct_1');
    manager.applyUsage('healthy', {
      five_hour: { utilization: 0.2, resets_at: LATER },
      seven_day: { utilization: 0.3, resets_at: LATER },
    });

    assert.equal(
      familyQuotaExhaustedOnly(scoped, manager.switchThreshold, 'fable', NOW),
      true,
      'the Fable sub-cap is the only exhausted window, so the Fable family is blocked',
    );
    assert.equal(
      familyQuotaExhaustedOnly(scoped, manager.switchThreshold, null, NOW),
      false,
      'a Fable-scoped window never blocks a non-Fable request',
    );
    assert.equal(
      familyQuotaExhaustedOnly(manager.find('healthy'), manager.switchThreshold, 'fable', NOW),
      false,
      'an account with no exhausted window at all is not "family-exhausted only"',
    );
    assert.equal(familyQuotaExhaustedOnly(null, manager.switchThreshold, 'fable', NOW), false);
  });

  it('is false when the common quota is exhausted', () => {
    const manager = makeManager(['both', 'commonOnly']);
    manager.applyUsage('both', {
      five_hour: { utilization: 1, resets_at: LATER },
      seven_day: { utilization: 0.3, resets_at: LATER },
      scoped_weekly: [{ key: 'fable', label: 'Fable', utilization: 1, resets_at: FABLE_RESET }],
    });
    manager.applyUsage('commonOnly', {
      five_hour: { utilization: 0.2, resets_at: LATER },
      seven_day: { utilization: 1, resets_at: LATER },
    });

    assert.equal(
      familyQuotaExhaustedOnly(manager.find('both'), manager.switchThreshold, 'fable', NOW),
      false,
      'a common window that is also exhausted makes this a global exhaustion, not a sub-cap one',
    );
    assert.equal(
      familyQuotaExhaustedOnly(manager.find('commonOnly'), manager.switchThreshold, 'fable', NOW),
      false,
    );
  });

  it('is false for a credential cooldown, a throttled account and an errored account', () => {
    const manager = makeManager(['cooldown', 'throttled', 'errored']);
    for (const id of ['cooldown', 'throttled', 'errored']) fableSubCapOnly(manager, id);
    manager.markCredentialRefreshRateLimited('cooldown', 300);
    manager.markRateLimited('throttled', 300);
    manager.markError('errored', 'authentication_error', 'OAuth token rejected');

    for (const id of ['cooldown', 'throttled', 'errored']) {
      assert.equal(
        familyQuotaExhaustedOnly(manager.find(id), manager.switchThreshold, 'fable', NOW),
        false,
        `${id}: the binding must not be treated as a sub-cap exhaustion`,
      );
      assert.equal(
        isCommonQuotaExhausted(manager.find(id), manager.switchThreshold),
        false,
        `${id}: neither predicate may claim a quota exhaustion for this account`,
      );
    }
  });

  it('delegates isCommonQuotaExhausted to the family-independent windows only', () => {
    const manager = makeManager(['fiveHour', 'sevenDay', 'tokenRate', 'scoped']);
    manager.applyUsage('fiveHour', { five_hour: { utilization: 1, resets_at: LATER } });
    manager.applyUsage('sevenDay', { seven_day: { utilization: 1, resets_at: LATER } });
    manager.updateQuota('tokenRate', {
      'anthropic-ratelimit-tokens-limit': '100',
      'anthropic-ratelimit-tokens-remaining': '0',
    });
    fableSubCapOnly(manager, 'scoped');

    assert.deepEqual([
      isCommonQuotaExhausted(manager.find('fiveHour'), manager.switchThreshold),
      isCommonQuotaExhausted(manager.find('sevenDay'), manager.switchThreshold),
      isCommonQuotaExhausted(manager.find('tokenRate'), manager.switchThreshold),
      isCommonQuotaExhausted(manager.find('scoped'), manager.switchThreshold),
      isCommonQuotaExhausted(null, manager.switchThreshold),
    ], [true, true, true, false, false]);
  });

  it('commonQuotaEvidence names a header reading, its value and its age', () => {
    const manager = makeManager(['header']);
    manager.updateQuota('header', {
      'anthropic-ratelimit-unified-5h-utilization': '1.02',
      'anthropic-ratelimit-unified-5h-reset': String(Math.floor(Date.parse(LATER) / 1000)),
      'anthropic-ratelimit-unified-7d-utilization': '0.4',
    });

    assert.deepEqual(
      commonQuotaEvidence(manager.find('header'), manager.switchThreshold, NOW + 412_000),
      { basis: ['5h'], util: 1.02, src: 'header', srcAgeMs: 412_000 },
    );
  });

  it('commonQuotaEvidence names a poll reading and keeps the larger value when two windows are over', () => {
    const manager = makeManager(['poll', 'both']);
    manager.applyUsage('poll', {
      five_hour: { utilization: 0.2, resets_at: LATER },
      seven_day: { utilization: 1, resets_at: LATER },
    });
    manager.applyUsage('both', {
      five_hour: { utilization: 1, resets_at: LATER },
      seven_day: { utilization: 1.05, resets_at: LATER },
    });

    assert.deepEqual(
      commonQuotaEvidence(manager.find('poll'), manager.switchThreshold, NOW),
      { basis: ['7d'], util: 1, src: 'poll', srcAgeMs: 0 },
    );
    assert.deepEqual(
      commonQuotaEvidence(manager.find('both'), manager.switchThreshold, NOW + 1_000),
      { basis: ['5h', '7d'], util: 1.05, src: 'poll', srcAgeMs: 1_000 },
    );
  });

  it('commonQuotaEvidence gives header and no age for the token and request rate limits', () => {
    const manager = makeManager(['tokenRate', 'requestRate']);
    manager.updateQuota('tokenRate', {
      'anthropic-ratelimit-tokens-limit': '100',
      'anthropic-ratelimit-tokens-remaining': '0',
    });
    manager.updateQuota('requestRate', {
      'anthropic-ratelimit-requests-limit': '50',
      'anthropic-ratelimit-requests-remaining': '0',
    });

    assert.deepEqual(
      commonQuotaEvidence(manager.find('tokenRate'), manager.switchThreshold, NOW),
      { basis: ['tokens'], util: 1, src: 'header', srcAgeMs: null },
    );
    assert.deepEqual(
      commonQuotaEvidence(manager.find('requestRate'), manager.switchThreshold, NOW),
      { basis: ['requests'], util: 1, src: 'header', srcAgeMs: null },
    );
  });

  it('commonQuotaEvidence is null exactly when isCommonQuotaExhausted is false', () => {
    const manager = makeManager(['healthy', 'scoped', 'fiveHour', 'unknownSource']);
    manager.applyUsage('healthy', {
      five_hour: { utilization: 0.2, resets_at: LATER },
      seven_day: { utilization: 0.3, resets_at: LATER },
    });
    fableSubCapOnly(manager, 'scoped');
    manager.applyUsage('fiveHour', { five_hour: { utilization: 1, resets_at: LATER } });
    manager.applyUsage('unknownSource', { five_hour: { utilization: 1, resets_at: LATER } });
    manager.find('unknownSource').quota.usageSource = 'something else';
    manager.find('unknownSource').quota.usageUpdatedAt = NOW + 5_000;
    // A ledger without a quota object counts as exhausted, with no window to name.
    const noQuota = { id: 'noQuota', quota: null };

    const accounts = [
      manager.find('healthy'),
      manager.find('scoped'),
      manager.find('fiveHour'),
      manager.find('unknownSource'),
      noQuota,
      null,
    ];
    for (const account of accounts) {
      assert.equal(
        commonQuotaEvidence(account, manager.switchThreshold, NOW) !== null,
        isCommonQuotaExhausted(account, manager.switchThreshold),
        `${account?.id ?? 'null'}: the evidence must exist exactly when the decision says exhausted`,
      );
    }
    assert.equal(commonQuotaEvidence(manager.find('healthy'), manager.switchThreshold, NOW), null);
    assert.equal(commonQuotaEvidence(manager.find('scoped'), manager.switchThreshold, NOW), null);
    assert.equal(commonQuotaEvidence(null, manager.switchThreshold, NOW), null);
    assert.deepEqual(
      commonQuotaEvidence(noQuota, manager.switchThreshold, NOW),
      { basis: [], util: null, src: null, srcAgeMs: null },
    );
    assert.deepEqual(
      commonQuotaEvidence(manager.find('unknownSource'), manager.switchThreshold, NOW),
      { basis: ['5h'], util: 1, src: null, srcAgeMs: null },
      'an unknown source and a reading time ahead of the clock are left out rather than guessed',
    );
  });

  it('commonQuotaEvidence reads the ledger without changing it', () => {
    const manager = makeManager(['fiveHour']);
    manager.applyUsage('fiveHour', { five_hour: { utilization: 1, resets_at: LATER } });
    const account = manager.find('fiveHour');
    const before = structuredClone(account.quota);
    const statusBefore = account.status;
    const eventsBefore = manager.events.length;

    // A clock past the 5h reset would make `refreshQuotaState` clear the window;
    // reading the evidence must not do that.
    const pastReset = Date.parse(LATER) + 1;
    assert.deepEqual(
      commonQuotaEvidence(account, manager.switchThreshold, pastReset),
      { basis: ['5h'], util: 1, src: 'poll', srcAgeMs: pastReset - NOW },
    );
    assert.deepEqual(account.quota, before);
    assert.equal(account.status, statusBefore);
    assert.equal(manager.events.length, eventsBefore);
  });
});

describe('findOrNull', () => {
  function makeManager() {
    return new AccountManager({
      accounts: [{ id: 'acct_1', name: 'a@example.com', type: 'oauth' }],
      switchThreshold: 1,
      now: () => 1000,
    });
  }

  it('returns the account for a known id or name', () => {
    const manager = makeManager();

    assert.equal(manager.findOrNull('acct_1').id, 'acct_1');
    assert.equal(manager.findOrNull('a@example.com').id, 'acct_1');
  });

  it('returns null where find() throws, so a removed binding can be detected', () => {
    const manager = makeManager();

    assert.throws(() => manager.find('gone'), /Unknown account: gone/);
    assert.equal(manager.findOrNull('gone'), null);
    assert.equal(manager.findOrNull(null), null);
    assert.equal(manager.findOrNull(''), null);
    assert.equal(manager.findOrNull(undefined), null);
  });
});

describe('selectForNewAssignment', () => {
  const NOW = Date.parse('2026-06-04T09:00:00.000Z');
  // 36h の週次リセット優先窓（DEFAULT_WEEKLY_RESET_PRIORITY_WINDOW_MS）の内と外。
  const SOON_WEEKLY = '2026-06-04T15:00:00.000Z'; // NOW + 6h  -> weeklyResetPriority = true
  const LATE_WEEKLY = '2026-06-08T09:00:00.000Z'; // NOW + 4d  -> weeklyResetPriority = false
  const FIVE_HOUR_RESET = '2026-06-04T12:00:00.000Z';

  function makeManager(ids) {
    return new AccountManager({
      accounts: ids.map(id => ({ id, name: `${id}@example.com`, type: 'oauth' })),
      switchThreshold: 1,
      now: () => NOW,
    });
  }

  /** `residual` は「残率」。utilization = 1 - residual で使用量へ直して台帳へ入れる。 */
  function setWindows(manager, id, { fiveHour = null, weekly = null, weeklyResetAt = LATE_WEEKLY, fableSubCap = null }) {
    const payload = {};
    if (fiveHour != null) payload.five_hour = { utilization: 1 - fiveHour, resets_at: FIVE_HOUR_RESET };
    if (weekly != null) payload.seven_day = { utilization: 1 - weekly, resets_at: weeklyResetAt };
    if (fableSubCap != null) {
      payload.scoped_weekly = [
        { key: 'fable', label: 'Fable', utilization: 1 - fableSubCap, resets_at: LATE_WEEKLY },
      ];
    }
    manager.applyUsage(id, payload);
  }

  function existingComparatorPick(manager, modelFamily = null) {
    return manager.bestAvailableSwitchCandidate({ excludeCurrent: false, modelFamily })?.account.id ?? null;
  }

  it('prefers 90% headroom over an 11% account whose weekly window resets sooner', () => {
    const manager = makeManager(['cand1', 'cand2']);
    setWindows(manager, 'cand1', { fiveHour: 0.11, weekly: 0.80, weeklyResetAt: SOON_WEEKLY });
    setWindows(manager, 'cand2', { fiveHour: 0.90, weekly: 0.95, weeklyResetAt: LATE_WEEKLY });

    assert.equal(
      existingComparatorPick(manager),
      'cand1',
      '既存比較器は weeklyResetPriority が第0キーなので残 11% を無条件に先着させる',
    );
    assert.equal(
      manager.selectForNewAssignment({ assignStopUtilization: 0.9 })?.id,
      'cand2',
      'cand1 は best(0.90) の 5 ポイント帯域から外れるので週次リセット優先まで到達しない',
    );
  });

  it('never hands a new Fable session to an account whose Fable sub-cap is at 95%', () => {
    const manager = makeManager(['cand1', 'cand2']);
    setWindows(manager, 'cand1', { fiveHour: 0.80, weekly: 0.70, fableSubCap: 0.05 });
    setWindows(manager, 'cand2', { fiveHour: 0.60, weekly: 0.50, fableSubCap: 0.90 });

    assert.equal(
      existingComparatorPick(manager, 'fable'),
      'cand1',
      '既存の maxUtilization は 5h/7d しか見ないので F7d 残 5% の口座を選ぶ',
    );
    assert.equal(
      manager.selectForNewAssignment({ modelFamily: 'fable', assignStopUtilization: 0.9 })?.id,
      'cand2',
      'headroom が F7d を同列に入れるので cand1 の min は 0.05 になり割当停止ゲートで落ちる',
    );
    assert.equal(
      manager.selectForNewAssignment({ modelFamily: null, assignStopUtilization: 0.9 })?.id,
      'cand1',
      '非 Fable の要求では F7d を見ないので cand1 が残る（scopeMatchesModelFamily）',
    );
  });

  it('breaks an exact tie by the number of warm sessions already bound', () => {
    const manager = makeManager(['cand1', 'cand2']);
    setWindows(manager, 'cand1', { fiveHour: 0.80, weekly: 0.70 });
    setWindows(manager, 'cand2', { fiveHour: 0.80, weekly: 0.70 });

    assert.equal(
      existingComparatorPick(manager),
      'cand1',
      '既存比較器の最終キーは台帳順なので常に同じ口座へ寄る',
    );
    assert.equal(
      manager.selectForNewAssignment({
        assignStopUtilization: 0.9,
        sessionCounts: new Map([['cand1', 12], ['cand2', 1]]),
      })?.id,
      'cand2',
      '5h 実消費が同点なので、温かいバインド数（第2キー）が台帳順より前で効く',
    );
    assert.equal(
      manager.selectForNewAssignment({
        assignStopUtilization: 0.9,
        sessionCounts: { cand1: 12, cand2: 1 },
      })?.id,
      'cand2',
      'summary().warmSessionsByAccount のような素のオブジェクトでも同じ結果になる',
    );
  });

  it('one missing window must not push a known candidate out of the band', () => {
    const manager = makeManager(['cand1', 'cand2']);
    setWindows(manager, 'cand1', { fiveHour: 0.40, weekly: 0.60 });
    setWindows(manager, 'cand2', { fiveHour: 0.95 }); // 7d の利用率が取得できない

    assert.equal(
      existingComparatorPick(manager),
      'cand2',
      '既存の maxUtilization は取得できた窓だけから作られるので欠測の口座が勝つ',
    );
    assert.equal(
      manager.selectForNewAssignment({ assignStopUtilization: 0.9 })?.id,
      'cand1',
      '欠測候補は帯域を決める前に分離されるので、帯域は既知の cand1 だけで決まる',
    );
  });

  it('disables the assign-stop gate when no account clears it', () => {
    const manager = makeManager(['low', 'lower']);
    setWindows(manager, 'low', { fiveHour: 0.08, weekly: 0.90 });
    setWindows(manager, 'lower', { fiveHour: 0.02, weekly: 0.90 });

    const selected = manager.selectForNewAssignment({ assignStopUtilization: 0.9 });

    assert.equal(selected?.id, 'low', 'ゲートを無効化したうえで残枠の大きい方を選ぶ');
  });

  it('honours the exclusion set and returns null once every account is excluded', () => {
    const manager = makeManager(['cand1', 'cand2']);
    setWindows(manager, 'cand1', { fiveHour: 0.90, weekly: 0.90 });
    setWindows(manager, 'cand2', { fiveHour: 0.40, weekly: 0.40 });

    assert.equal(manager.selectForNewAssignment({})?.id, 'cand1');
    assert.equal(
      manager.selectForNewAssignment({ excludeAccountIds: new Set(['cand1']) })?.id,
      'cand2',
      'attemptedAccountIds をそのまま渡せる（Set）',
    );
    assert.equal(
      manager.selectForNewAssignment({ excludeAccountIds: ['cand1'] })?.id,
      'cand2',
      '配列でも同じ',
    );
    assert.equal(manager.selectForNewAssignment({ excludeAccountIds: ['cand1', 'cand2'] }), null);
  });

  it('reads an account object or a plain id in the exclusion set and ignores anything else', () => {
    // 除外集合は口座 id（文字列）で渡すのが結線側の約束。口座オブジェクトが
    // 紛れ込んでも黙って一致しないまま通すのではなく id を取り出し、それ以外の値は
    // 集合へ入れない——旧実装は任意の反復可能物をそのまま Set にしていた。
    const manager = makeManager(['cand1', 'cand2', 'cand3']);
    setWindows(manager, 'cand1', { fiveHour: 0.90, weekly: 0.90 });
    setWindows(manager, 'cand2', { fiveHour: 0.80, weekly: 0.80 });
    setWindows(manager, 'cand3', { fiveHour: 0.40, weekly: 0.40 });

    assert.equal(
      manager.selectForNewAssignment({ excludeAccountIds: [manager.find('cand1')] })?.id,
      'cand2',
      '口座オブジェクトは id として読む',
    );
    assert.equal(
      manager.selectForNewAssignment({
        excludeAccountIds: [manager.find('cand1'), 'cand2', null, 42, {}, undefined],
      })?.id,
      'cand3',
      '文字列と口座オブジェクトだけが効き、残りは無視される',
    );
    assert.equal(
      manager.selectForNewAssignment({ excludeAccountIds: [null, 42, {}, ['cand1']] })?.id,
      'cand1',
      '非 id の値は誰も除外しない',
    );
  });

  // 並べ替えの見直しで週次リセット優先は第3キーへ降格した。5h 実消費と温かい
  // バインド数が並んで初めて効くので、この回帰は 5h 側を同点にしたうえで帯域の差を
  // 7d 側で作る。差を 5h 側で作ると、降格した鍵まで到達せずに 5h の小さいほうが勝つ。
  it('lets the weekly-reset priority decide only inside the band, and only after the load keys tie', () => {
    const manager = makeManager(['soon', 'late']);
    setWindows(manager, 'soon', { fiveHour: 0.80, weekly: 0.90, weeklyResetAt: SOON_WEEKLY });
    setWindows(manager, 'late', { fiveHour: 0.80, weekly: 0.92, weeklyResetAt: LATE_WEEKLY });

    assert.equal(
      manager.selectForNewAssignment({ assignStopUtilization: 0.9 })?.id,
      'soon',
      'best=0.80 の帯域（0.75 以上）に両方入り、5h 実消費（0.20）も warm（0）も同点なので週次リセット優先が効く',
    );
  });

  // --- 並べ替えの見直しで先頭へ置いた2つの鍵 ---------------------
  //
  // 帯域（best から 5 ポイント）・受入ゲート 0.90・欠測分離・全滅時の
  // ゲート解除は以前のまま。**帯域の中の並べ替えだけ**を差し替える。

  it('ranks the band by the real 5h load before the残枠 keys', () => {
    const manager = makeManager(['tight7d', 'busy5h']);
    // tight7d は 5h をほとんど使っていないが、週次が狭いので headroom.min は小さい。
    setWindows(manager, 'tight7d', { fiveHour: 0.90, weekly: 0.76 });
    // busy5h は残枠の最小値では勝つが、5h を 22% 使っている。
    setWindows(manager, 'busy5h', { fiveHour: 0.78, weekly: 0.95 });

    assert.equal(
      manager.selectForNewAssignment({ assignStopUtilization: 0.9 })?.id,
      'tight7d',
      'best=0.78 の帯域（0.73 以上）に両方入り、第1キーの 5h 実消費（0.10 < 0.22）で決まる',
    );
  });

  it('keeps the load key ahead of the warm count', () => {
    const manager = makeManager(['lighter', 'idle']);
    setWindows(manager, 'lighter', { fiveHour: 0.80, weekly: 0.95 });
    setWindows(manager, 'idle', { fiveHour: 0.78, weekly: 0.95 });

    assert.equal(
      manager.selectForNewAssignment({
        assignStopUtilization: 0.9,
        sessionCounts: { lighter: 12, idle: 0 },
      })?.id,
      'lighter',
      '温かいセッションが12本ぶら下がっていても、5h 実消費が小さいほうが先（第1キー）',
    );
  });

  it('sorts an unreadable 5h window last instead of treating it as idle', () => {
    const manager = makeManager(['noFiveHour', 'knownLoad']);
    // どちらも窓が1つ欠けているので、欠測の分離では同じ組に入る。
    setWindows(manager, 'noFiveHour', { weekly: 0.90 });
    setWindows(manager, 'knownLoad', { fiveHour: 0.86 });

    assert.equal(
      manager.selectForNewAssignment({ assignStopUtilization: 0.9 })?.id,
      'knownLoad',
      '5h が読めない口座を「使っていない」とは読まない（残枠では noFiveHour が勝つ）',
    );
  });

  it('reads an expired 5h window as zero load', () => {
    const manager = makeManager(['expired']);
    setWindows(manager, 'expired', { fiveHour: 0.05, weekly: 0.90 });
    const account = manager.find('expired');
    const afterReset = Date.parse(FIVE_HOUR_RESET) + 1;

    assert.equal(
      manager.newAssignmentCandidate(account, 0, null, Date.parse(FIVE_HOUR_RESET) - 1, null).load5h,
      0.95,
      'リセット前は実消費をそのまま読む',
    );
    assert.equal(
      manager.newAssignmentCandidate(account, 0, null, afterReset, null).load5h,
      0,
      'リセット時刻を過ぎた 5h の値は 0 として扱う（欠測ではない）',
    );
  });

  // 旧値（残 0.90 / 0.85）は ASSIGN_BAND_EPSILON を 0 にしても緑になり、
  // この回帰は epsilon を一度も踏んでいなかった。残枠を 0.06〜1.00 まで 1 ポイント
  // 刻みで振ると、95 組のうち 29 組で「ちょうど 5 ポイント下」の候補が帯域の外へ
  // 落ちる（1 - (1 - x) の往復で生じる二進小数の誤差）。0.30 / 0.25 はその 1 つだが、
  // 誤差があるのは候補側ではなく best 側である——0.25 は 1 - (1 - 0.25) = 0.25 と
  // 誤差なく戻るのに対し、0.30 は 0.30000000000000004 へずれるため、帯域の下端が
  // 0.25000000000000006 になって候補の 0.25 をわずかに上回る。
  // 値を落ちる組へ差し替えて、epsilon が無いと 'best' が選ばれることを固定する。
  //
  // 並べ替えの見直しで第1キーが 5h 実消費になったため、残枠の差を 5h 側で作ると
  // 帯域へ入る前に第1キーで決着して epsilon を踏まない。差は 7d 側で作り、5h は同点に
  // 揃えて、帯域の中に残った 'edge' を週次リセット優先（第3キー）で選ばせる。
  it('keeps a candidate exactly five points below the best inside the band', () => {
    const manager = makeManager(['best', 'edge']);
    setWindows(manager, 'best', { fiveHour: 0.90, weekly: 0.30, weeklyResetAt: LATE_WEEKLY });
    setWindows(manager, 'edge', { fiveHour: 0.90, weekly: 0.25, weeklyResetAt: SOON_WEEKLY });

    assert.equal(
      manager.selectForNewAssignment({ assignStopUtilization: 0.9 })?.id,
      'edge',
      '帯域はちょうど 5 ポイントまでを含む（0.30 - 0.05 の二進小数誤差で落とさない）',
    );
  });

  it('uses candidates with a missing window only when no complete candidate is left', () => {
    const manager = makeManager(['knownSmall', 'missingLarge']);
    setWindows(manager, 'knownSmall', { fiveHour: 0.30, weekly: 0.40 });
    setWindows(manager, 'missingLarge', { fiveHour: 0.70 });

    assert.equal(
      manager.selectForNewAssignment({ assignStopUtilization: 0.9 })?.id,
      'knownSmall',
      '既知候補が1つでもあれば欠測候補は使わない',
    );
    assert.equal(
      manager.selectForNewAssignment({
        assignStopUtilization: 0.9,
        excludeAccountIds: ['knownSmall'],
      })?.id,
      'missingLarge',
      '既知候補が0になって初めて欠測候補が順位付けの対象になる',
    );
  });

  it('keeps an account whose windows are all missing as a candidate', () => {
    const manager = makeManager(['unknown', 'known']);

    assert.equal(
      manager.selectForNewAssignment({ assignStopUtilization: 0.9 })?.id,
      'unknown',
      '全窓欠測でも候補から外さない（使用量が未取得の口座で要求を止めない）',
    );

    setWindows(manager, 'known', { fiveHour: 0.30, weekly: 0.30 });

    assert.equal(
      manager.selectForNewAssignment({ assignStopUtilization: 0.9 })?.id,
      'known',
      '既知候補があるときは全窓欠測の口座を選ばない',
    );
  });

  it('returns null when every account is unavailable so the caller keeps the current exhausted path', () => {
    const manager = makeManager(['cand1', 'cand2']);
    setWindows(manager, 'cand1', { fiveHour: 0, weekly: 0.90 });
    setWindows(manager, 'cand2', { fiveHour: 0, weekly: 0.90 });

    assert.equal(manager.selectForNewAssignment({}), null);
  });

  // 予約段は「結び付け先の利用率が drainStartUtilization 以上か」を
  // 判定する。その利用率は選択側と同じ残枠の読み方でなければならないので、
  // 台帳が持つ読み方をそのまま外へ出す（proxy 側で 5h/7d/サブキャップを数え直さない）。
  it('exposes the same headroom the selector uses so the reservation stage can read the utilisation', () => {
    const manager = makeManager(['cand1']);
    setWindows(manager, 'cand1', { fiveHour: 0.40, weekly: 0.70, fableSubCap: 0.05 });

    assert.deepEqual(
      manager.assignmentHeadroomFor(manager.find('cand1'), null),
      { min: 0.4, complete: true },
      '非 Fable の要求では 5h/7d の残枠の小さいほう＝利用率 60%',
    );
    const fable = manager.assignmentHeadroomFor(manager.find('cand1'), 'fable');
    // 残率は `1 - (1 - 0.05)` の往復なので二進小数の誤差が乗る（帯域の epsilon の回帰と同じ理由）。
    assert.ok(
      Math.abs(fable.min - 0.05) < 1e-9 && fable.complete === true,
      `Fable の要求ではサブキャップも同列に数える＝利用率 95%: ${JSON.stringify(fable)}`,
    );
    assert.deepEqual(
      manager.assignmentHeadroomFor(null, null),
      { min: null, complete: false },
      '口座が無いときは「読めなかった」として返す（利用率 0 と誤読させない）',
    );
  });

  // 結び付け先は選択の対象から外されるので、台帳の窓が古いまま残りうる。読みだけで、
  // リセットを過ぎた窓を refreshQuotaState が消した後と同じに扱う。
  it('reads a 5h window whose reset has passed as refreshQuotaState would leave it, without writing the ledger', () => {
    const clock = { ms: NOW };
    const manager = new AccountManager({
      accounts: [{ id: 'bound', type: 'oauth' }],
      switchThreshold: 1,
      now: () => clock.ms,
    });
    manager.applyUsage('bound', {
      five_hour: { utilization: 0.9, resets_at: new Date(NOW + 30_000).toISOString() },
      seven_day: { utilization: 0.3, resets_at: LATE_WEEKLY },
    });
    clock.ms = NOW + 60_000;
    const account = manager.find('bound');
    const quotaBefore = structuredClone(account.quota);

    const read = manager.assignmentHeadroomFor(account, null);

    assert.deepEqual(account.quota, quotaBefore, '読むだけで台帳は書き換えない');
    assert.deepEqual(read, { min: 0.7, complete: false }, 'リセット済みの 5h は読めなかった窓として扱う');
    manager.refreshQuotaState(account);
    assert.deepEqual(manager.assignmentHeadroomFor(account, null), read, '更新した後の読みと同じ');
  });

  it('leaves a Fable weekly sub-cap whose reset has passed out of the Fable reading', () => {
    const clock = { ms: NOW };
    const manager = new AccountManager({
      accounts: [{ id: 'bound', type: 'oauth' }],
      switchThreshold: 1,
      now: () => clock.ms,
    });
    manager.applyUsage('bound', {
      five_hour: { utilization: 0.2, resets_at: FIVE_HOUR_RESET },
      seven_day: { utilization: 0.3, resets_at: LATE_WEEKLY },
      scoped_weekly: [
        { key: 'fable', label: 'Fable', utilization: 0.95, resets_at: new Date(NOW + 30_000).toISOString() },
      ],
    });
    clock.ms = NOW + 60_000;
    const account = manager.find('bound');

    const read = manager.assignmentHeadroomFor(account, 'fable');

    assert.equal(account.quota.weeklyScoped.length, 1, '読むだけで台帳の系統別の枠は消さない');
    assert.deepEqual(read, { min: 0.7, complete: true }, 'リセット済みの系統別の枠は数えない');
    manager.refreshQuotaState(account);
    assert.deepEqual(manager.assignmentHeadroomFor(account, 'fable'), read, '更新した後の読みと同じ');
  });

  it('does not multiply quota-exhausted events when the selector evaluates the same account repeatedly', () => {
    const manager = makeManager(['exhausted', 'healthy']);
    setWindows(manager, 'exhausted', { fiveHour: 0, weekly: 0.90 });
    setWindows(manager, 'healthy', { fiveHour: 0.80, weekly: 0.80 });

    const before = manager.events.filter(event => event.type === 'quota-exhausted').length;
    for (let i = 0; i < 50; i += 1) {
      assert.equal(manager.selectForNewAssignment({ assignStopUtilization: 0.9 })?.id, 'healthy');
    }
    const after = manager.events.filter(event => event.type === 'quota-exhausted').length;

    assert.equal(before, 1, '枯渇は台帳へ取り込んだ時点で1件だけ積まれている');
    assert.equal(after, 1, 'セレクタが同じ口座を何度評価しても quota-exhausted は増えない');
  });

  // The order a status reader is shown. Row k is what the selector returns once
  // the k-1 rows above it are excluded, so the expectations below are written
  // out by account name instead of being derived from the selector.
  describe('newAssignmentOrder', () => {
    const row = (id, overStopLine) => ({ account: id, accountName: `${id}@example.com`, overStopLine });
    const ids = order => order.map(entry => entry.account);

    /** A (0.50 left), B (0.46 left, 3 warm sessions), C (0.42 left, idle 5h window). */
    function makeRedrawnBandManager() {
      const manager = makeManager(['acct_a', 'acct_b', 'acct_c']);
      setWindows(manager, 'acct_a', { fiveHour: 0.50, weekly: 0.50 });
      setWindows(manager, 'acct_b', { fiveHour: 0.50, weekly: 0.46 });
      setWindows(manager, 'acct_c', { fiveHour: 0.90, weekly: 0.42 });
      return manager;
    }
    const REDRAWN_BAND_WARM = { acct_b: 3 };

    function assertMatchesSelectorUnderExclusion(manager, options) {
      const order = manager.newAssignmentOrder(options);
      for (let k = 0; k < order.length; k += 1) {
        assert.equal(
          manager.selectForNewAssignment({
            ...options,
            excludeAccountIds: ids(order).slice(0, k),
          })?.id,
          order[k].account,
          `row ${k} must be the selector's answer once the ${k} rows above it are excluded`,
        );
      }
      assert.equal(
        manager.selectForNewAssignment({ ...options, excludeAccountIds: ids(order) }),
        null,
        'nothing is left once every listed account is excluded',
      );
      return order;
    }

    it('follows the band as it is redrawn after each exclusion, not one sorted band', () => {
      const manager = makeRedrawnBandManager();

      const order = manager.newAssignmentOrder({
        assignStopUtilization: 0.9,
        sessionCounts: REDRAWN_BAND_WARM,
      });

      // The first band holds A and B only; sorting it would give A, B, C. With A
      // excluded the band is redrawn around B and now takes C in, and C wins it
      // on the 5h load.
      assert.deepEqual(order, [
        row('acct_a', false),
        row('acct_c', false),
        row('acct_b', false),
      ]);
    });

    it('lists, at every position, the account the selector returns with the rows above excluded', () => {
      const redrawn = makeRedrawnBandManager();
      assertMatchesSelectorUnderExclusion(redrawn, {
        assignStopUtilization: 0.9,
        sessionCounts: REDRAWN_BAND_WARM,
      });
      assertMatchesSelectorUnderExclusion(redrawn, {
        modelFamily: 'fable',
        assignStopUtilization: 0.5,
        sessionCounts: new Map([['acct_a', 2]]),
      });

      const gated = makeManager(['out2', 'in2', 'out1', 'in1']);
      setWindows(gated, 'in1', { fiveHour: 0.60, weekly: 0.90 });
      setWindows(gated, 'in2', { fiveHour: 0.30, weekly: 0.90 });
      setWindows(gated, 'out1', { fiveHour: 0.08, weekly: 0.90 });
      setWindows(gated, 'out2', { fiveHour: 0.02, weekly: 0.90 });
      const order = assertMatchesSelectorUnderExclusion(gated, { assignStopUtilization: 0.9 });
      assert.equal(order.length, 4);
    });

    it('lists every account inside the assign-stop line first and marks the rest', () => {
      const manager = makeManager(['out2', 'in2', 'out1', 'in1']);
      setWindows(manager, 'in1', { fiveHour: 0.60, weekly: 0.90 });
      setWindows(manager, 'in2', { fiveHour: 0.30, weekly: 0.90 });
      setWindows(manager, 'out1', { fiveHour: 0.08, weekly: 0.90 });
      setWindows(manager, 'out2', { fiveHour: 0.02, weekly: 0.90 });

      assert.deepEqual(manager.newAssignmentOrder({ assignStopUtilization: 0.9 }), [
        row('in1', false),
        row('in2', false),
        row('out1', true),
        row('out2', true),
      ]);
      // The line is the setting, not a constant: at 0.5 only `in1` stays inside.
      assert.deepEqual(manager.newAssignmentOrder({ assignStopUtilization: 0.5 }), [
        row('in1', false),
        row('in2', true),
        row('out1', true),
        row('out2', true),
      ]);
    });

    it('marks every row when no account is inside the assign-stop line', () => {
      const manager = makeManager(['low', 'lower']);
      setWindows(manager, 'low', { fiveHour: 0.08, weekly: 0.90 });
      setWindows(manager, 'lower', { fiveHour: 0.02, weekly: 0.90 });

      const order = manager.newAssignmentOrder({ assignStopUtilization: 0.9 });

      assert.deepEqual(order, [row('low', true), row('lower', true)]);
      assert.equal(
        order[0].account,
        manager.selectForNewAssignment({ assignStopUtilization: 0.9 })?.id,
        'the head is the account the selector picks with the line released',
      );
    });

    it('marks an account whose windows could not be read the way the selector gates it', () => {
      const manager = makeManager(['partial', 'unread', 'known']);
      setWindows(manager, 'known', { fiveHour: 0.60, weekly: 0.90 });
      setWindows(manager, 'partial', { fiveHour: 0.95 }); // the weekly window could not be read

      // `unread` has no reading at all, so the selector never admits it through
      // the line: it is reached only after both admitted accounts are excluded.
      // `partial` clears the line on the one window it has.
      assert.deepEqual(manager.newAssignmentOrder({ assignStopUtilization: 0.9 }), [
        row('known', false),
        row('partial', false),
        row('unread', true),
      ]);
      assert.equal(
        manager.selectForNewAssignment({
          assignStopUtilization: 0.9,
          excludeAccountIds: ['known'],
        })?.id,
        'partial',
        'the selector keeps the line while `partial` is still inside it',
      );

      const allOutside = makeManager(['unread', 'out1']);
      setWindows(allOutside, 'out1', { fiveHour: 0.08, weekly: 0.90 });
      assert.deepEqual(allOutside.newAssignmentOrder({ assignStopUtilization: 0.9 }), [
        row('out1', true),
        row('unread', true),
      ]);
    });

    it('marks an account that is past the line on its Fable allowance alone for Fable requests only', () => {
      const manager = makeManager(['fable_tight', 'free']);
      // `fable_tight` has the most room on both shared windows but only 5% of its
      // Fable allowance left, which a Fable request counts and no other request does.
      setWindows(manager, 'fable_tight', { fiveHour: 0.80, weekly: 0.90, fableSubCap: 0.05 });
      setWindows(manager, 'free', { fiveHour: 0.78, weekly: 0.90, fableSubCap: 0.80 });

      assert.deepEqual(
        manager.newAssignmentOrder({ modelFamily: 'fable', assignStopUtilization: 0.9 }),
        [row('free', false), row('fable_tight', true)],
      );
      assert.deepEqual(
        manager.newAssignmentOrder({ modelFamily: null, assignStopUtilization: 0.9 }),
        [row('fable_tight', false), row('free', false)],
      );
    });

    it('marks an account whose usage is exactly on the assign-stop line', () => {
      const manager = makeManager(['on_line', 'inside']);
      // Half of the weekly window is used, which is the line itself once the line
      // is set to 0.5. (0.5 is exact in binary, so the reading sits on the line
      // and not a rounding step to either side of it.)
      setWindows(manager, 'on_line', { fiveHour: 0.90, weekly: 0.50 });
      setWindows(manager, 'inside', { fiveHour: 0.60, weekly: 0.51 });

      // On the line counts as past it. `on_line` has the lighter 5h window and
      // would lead if the line admitted it; it is listed last and marked instead.
      assert.deepEqual(manager.newAssignmentOrder({ assignStopUtilization: 0.5 }), [
        row('inside', false),
        row('on_line', true),
      ]);
    });

    it('leaves out every account that cannot take a request right now', () => {
      const manager = makeManager(['exhausted', 'throttled', 'broken', 'fable_out', 'healthy']);
      setWindows(manager, 'exhausted', { fiveHour: 0, weekly: 0.90 });
      setWindows(manager, 'throttled', { fiveHour: 0.90, weekly: 0.90 });
      setWindows(manager, 'broken', { fiveHour: 0.90, weekly: 0.90 });
      setWindows(manager, 'fable_out', { fiveHour: 0.70, weekly: 0.90, fableSubCap: 0 });
      setWindows(manager, 'healthy', { fiveHour: 0.80, weekly: 0.90 });
      manager.markRateLimited('throttled', 60);
      manager.markError('broken', 'authentication_error', 'OAuth token rejected');

      // The Fable sub-cap blocks `fable_out` for Fable requests only.
      assert.deepEqual(
        manager.newAssignmentOrder({ modelFamily: 'fable', assignStopUtilization: 0.9 }),
        [row('healthy', false)],
      );
      assert.deepEqual(
        manager.newAssignmentOrder({ modelFamily: null, assignStopUtilization: 0.9 }),
        [row('healthy', false), row('fable_out', false)],
      );
    });

    it('returns an empty list when no account is usable', () => {
      const manager = makeManager(['exhausted']);
      setWindows(manager, 'exhausted', { fiveHour: 0, weekly: 0.90 });

      assert.deepEqual(manager.newAssignmentOrder({ assignStopUtilization: 0.9 }), []);
    });

    it('changes neither the saved state nor the event log once the status has been read', () => {
      const manager = makeManager(['exhausted', 'throttled', 'fable_out', 'healthy']);
      setWindows(manager, 'exhausted', { fiveHour: 0, weekly: 0.90 });
      setWindows(manager, 'throttled', { fiveHour: 0.90, weekly: 0.90 });
      setWindows(manager, 'fable_out', { fiveHour: 0.70, weekly: 0.90, fableSubCap: 0 });
      setWindows(manager, 'healthy', { fiveHour: 0.80, weekly: 0.90 });
      manager.markRateLimited('throttled', 60);

      // The status endpoint evaluates `getStatus()` before it builds the order.
      manager.getStatus();
      const stateBefore = JSON.stringify(manager.exportState());
      const eventsBefore = manager.events.length;

      const fable = manager.newAssignmentOrder({ modelFamily: 'fable', assignStopUtilization: 0.9 });
      const other = manager.newAssignmentOrder({ modelFamily: null, assignStopUtilization: 0.9 });

      assert.deepEqual(ids(fable), ['healthy']);
      assert.deepEqual(ids(other), ['healthy', 'fable_out']);
      assert.equal(JSON.stringify(manager.exportState()), stateBefore);
      assert.equal(manager.events.length, eventsBefore);
    });

    it('reads the warm session counts from a plain object and from a Map alike', () => {
      const manager = makeRedrawnBandManager();

      const fromObject = manager.newAssignmentOrder({
        assignStopUtilization: 0.9,
        sessionCounts: { acct_a: 4, acct_b: 1 },
      });
      const fromMap = manager.newAssignmentOrder({
        assignStopUtilization: 0.9,
        sessionCounts: new Map([['acct_a', 4], ['acct_b', 1]]),
      });

      // B now has fewer warm sessions than A, so it leads the first band. With B
      // excluded the band is drawn around A alone and C falls outside it.
      assert.deepEqual(ids(fromObject), ['acct_b', 'acct_a', 'acct_c']);
      assert.deepEqual(fromMap, fromObject);
    });
  });
});

describe('credential identity の戻り値', () => {
  // sticky affinity は「口座 id は同じだが資格情報が別物になった」ことを自分では
  // 判定できない（台帳には同じ id の行が残る）。判定しているのは replaceAccounts と
  // restoreState の内部だけなので、その結果を戻り値として外へ出す。
  // 受け取った側は該当口座の基本バインドと副バインドを両方破棄する。
  function makeManager(accounts) {
    return new AccountManager({
      accounts,
      switchThreshold: 1,
      now: () => 1000,
    });
  }

  const LEDGER = [
    { id: 'acct_1', name: 'a@example.com', type: 'oauth', accountUuid: 'uuid-1', credentialRevision: 'revision-1' },
    { id: 'acct_2', name: 'b@example.com', type: 'oauth', accountUuid: 'uuid-2', credentialRevision: 'revision-1' },
    { id: 'acct_3', name: 'c@example.com', type: 'oauth', accountUuid: 'uuid-3', credentialRevision: 'revision-1' },
  ];

  function savedEntry(id, { accountUuid, credentialRevision }) {
    return {
      id,
      accountUuid,
      credentialRevision,
      status: 'ready',
      quota: {},
      usage: {},
      rateLimitedUntil: null,
      temporaryUnavailableReason: null,
      errorReason: null,
    };
  }

  it('replaceAccounts returns the ids whose credential identity changed', () => {
    const manager = makeManager(LEDGER);

    const changed = manager.replaceAccounts([
      // 資格情報の版が上がった＝別の資格情報になった。
      { id: 'acct_1', name: 'a@example.com', type: 'oauth', accountUuid: 'uuid-1', credentialRevision: 'revision-2' },
      // 同じ id のまま別組織のアカウントへ繋ぎ直された。
      { id: 'acct_2', name: 'b@example.com', type: 'oauth', accountUuid: 'uuid-2b', credentialRevision: 'revision-1' },
      // 何も変わっていない。
      { id: 'acct_3', name: 'c@example.com', type: 'oauth', accountUuid: 'uuid-3', credentialRevision: 'revision-1' },
      // 新しく足された口座。バインドが存在しえないので「変わった」には入らない。
      { id: 'acct_4', name: 'd@example.com', type: 'oauth', accountUuid: 'uuid-4', credentialRevision: 'revision-1' },
    ]);

    assert.deepEqual(changed, ['acct_1', 'acct_2']);
  });

  it('replaceAccounts returns an empty array when no credential identity changed', () => {
    const manager = makeManager(LEDGER);

    // 口座が台帳から消えるのは credential_changed ではなく account_removed の事象で、
    // affinity 側は prune が受け持つ。ここには載せない。
    const changed = manager.replaceAccounts([
      { id: 'acct_1', name: 'a@example.com', type: 'oauth', accountUuid: 'uuid-1', credentialRevision: 'revision-1' },
      { id: 'acct_3', name: 'c@example.com', type: 'oauth', accountUuid: 'uuid-3', credentialRevision: 'revision-1' },
    ]);

    assert.ok(Array.isArray(changed));
    assert.deepEqual(changed, []);
  });

  it('restoreState returns the ids whose credential identity changed', () => {
    const manager = makeManager(LEDGER);

    const changed = manager.restoreState({
      version: 1,
      currentAccount: 'acct_1',
      accounts: [
        // 保存時より資格情報の版が上がっている。
        savedEntry('acct_1', { accountUuid: 'uuid-1', credentialRevision: 'revision-0' }),
        // 保存時と別のアカウントが同じ id に載っている。
        savedEntry('acct_2', { accountUuid: 'uuid-old', credentialRevision: 'revision-1' }),
        // 変化なし。
        savedEntry('acct_3', { accountUuid: 'uuid-3', credentialRevision: 'revision-1' }),
        // 台帳から消えた口座の保存分。台帳に無いので何も返さない。
        savedEntry('acct_gone', { accountUuid: 'uuid-9', credentialRevision: 'revision-1' }),
      ],
    });

    assert.deepEqual(changed, ['acct_1', 'acct_2']);
  });

  it('restoreState returns an empty array when no credential identity changed', () => {
    const manager = makeManager(LEDGER);

    const changed = manager.restoreState({
      version: 1,
      currentAccount: 'acct_1',
      accounts: [
        savedEntry('acct_1', { accountUuid: 'uuid-1', credentialRevision: 'revision-1' }),
        savedEntry('acct_2', { accountUuid: 'uuid-2', credentialRevision: 'revision-1' }),
        // 保存側に行が無い口座は「変わったかもしれない」側へ倒れる。
        // 「1件も変わっていない」を見るこのケースは台帳の3口座すべてを保存側にも置く。
        savedEntry('acct_3', { accountUuid: 'uuid-3', credentialRevision: 'revision-1' }),
      ],
    });

    assert.ok(Array.isArray(changed));
    assert.deepEqual(changed, []);
  });

  it('returns an empty array for a non-object saved state', () => {
    // 唯一の注意点。早期 return が裸の `return;` のままだと、保存データが
    // 壊れているときにだけ affinity が undefined を受け取る（正常系では
    // 露見しない）。全 return 経路が配列であることを固定する。
    const manager = makeManager(LEDGER);

    for (const savedState of [null, undefined, 'not-an-object', 42, false]) {
      const changed = manager.restoreState(savedState);
      assert.ok(Array.isArray(changed), `${String(savedState)} でも配列を返す`);
      assert.deepEqual(changed, []);
    }

    assert.deepEqual(manager.accounts.map(account => account.id), ['acct_1', 'acct_2', 'acct_3']);
  });
});

// ---------------------------------------------------------------------------
// 保存側に対応する行が無い口座
//
// `restoreState` は「保存時と資格情報が別物になった口座」の一覧を返し、sticky の表は
// その口座へのバインドを捨てる。保存側の行が壊れている（id が文字列でない）
// ときや、そもそも行が無いとき、旧実装は「変化なし」として黙って読み飛ばしていた。
// 資格情報が同じである証拠がどこにも無いので、これらは安全側＝変わった側へ倒す。
// バインドが無ければ evictAccounts は1行も落とさないので、実害は無い。
// ---------------------------------------------------------------------------

describe('保存側に対応エントリが無い口座', () => {
  const LEDGER = [
    { id: 'acct_1', name: 'a@example.com', type: 'oauth', accountUuid: 'uuid-1', credentialRevision: 'revision-1' },
    { id: 'acct_2', name: 'b@example.com', type: 'oauth', accountUuid: 'uuid-2', credentialRevision: 'revision-1' },
  ];

  function makeManager() {
    return new AccountManager({ accounts: LEDGER, switchThreshold: 1, now: () => 1000 });
  }

  function savedEntry(id) {
    return {
      id,
      accountUuid: id === 'acct_1' ? 'uuid-1' : 'uuid-2',
      credentialRevision: 'revision-1',
      status: 'ready',
      quota: {},
      usage: {},
      rateLimitedUntil: null,
      temporaryUnavailableReason: null,
      errorReason: null,
    };
  }

  it('reports an account whose saved entry has a non-string id as credential changed', () => {
    const manager = makeManager();

    const changed = manager.restoreState({
      version: 1,
      accounts: [
        savedEntry('acct_1'),
        // 壊れた行。id で引けないので acct_2 の保存分は存在しないのと同じである。
        { ...savedEntry('acct_2'), id: 42 },
      ],
    });

    assert.deepEqual(changed, ['acct_2']);
  });

  it('reports an account the saved state does not know at all', () => {
    const manager = makeManager();

    // 保存より後に足された口座。バインドは存在しえないので実害は無いが、
    // 「資格情報が同じ」と断じる根拠も無いので変わった側へ入れる。
    const changed = manager.restoreState({ version: 1, accounts: [savedEntry('acct_1')] });

    assert.deepEqual(changed, ['acct_2']);
  });

  it('keeps returning an empty array when every account has a usable saved entry', () => {
    const manager = makeManager();

    const changed = manager.restoreState({
      version: 1,
      accounts: [savedEntry('acct_1'), savedEntry('acct_2')],
    });

    assert.deepEqual(changed, []);
  });
});

// ---------------------------------------------------------------------------
// events の条件付き永続化とメモリ上限
//
// `getStatus()` は `events` の先頭50件を返し、`src/monitor.js` はその先頭8件を描く。
// 復元すれば再起動直後の status JSON と CLI 出力は「復元しない現行」と必ず変わるので、
// 保存・復元もメモリ上限50件も **sticky が有効なときだけ** 行う。既定（`mode:"off"`）は
// 1点も変えない——`runtime-state.json`・`/internal/status`・`claude-rotator status` の
// すべてが現行とバイト同一である（上限を持たない現行の問題は別件として残す）。
//
// 台帳は sticky の表も mode 文字列も知らない。受け取るのは「履歴として扱うか」の
// 真偽値1つだけで、その値を決めるのは結線側（proxy-server / cli）である。
// ---------------------------------------------------------------------------

describe('events の条件付き永続化とメモリ上限', () => {
  function makeManager(options = {}) {
    return new AccountManager({
      accounts: [
        { id: 'acct_1', name: 'a@example.com', type: 'oauth' },
        { id: 'acct_2', name: 'b@example.com', type: 'oauth' },
      ],
      switchThreshold: 1,
      now: () => 1000,
      ...options,
    });
  }

  function fill(manager, count) {
    for (let index = 0; index < count; index += 1) {
      manager.recordProxyRequest({
        account: 'acct_1',
        method: 'POST',
        path: '/v1/messages',
        outcome: 'ok',
        durationMs: index,
      });
    }
  }

  it('keeps the unbounded current behaviour and writes no events key while the history is off', () => {
    const manager = makeManager();

    fill(manager, 60);

    assert.equal(manager.events.length, 60, 'off では上限を適用しない（現行のまま）');
    const saved = manager.exportState();
    assert.equal('events' in saved, false, 'off では保存しない');

    const restarted = makeManager();
    restarted.restoreState({
      ...saved,
      events: [{ at: '2026-09-16T09:00:00.000Z', type: 'reload', accounts: 2 }],
    });
    assert.deepEqual(restarted.events, [], 'off では保存側に events があっても読み戻さない');
    assert.deepEqual(restarted.getStatus().events, []);
  });

  it('applies the 50-entry cap and carries the history across a restart while it is on', () => {
    const manager = makeManager({ eventHistory: true });

    fill(manager, 60);

    assert.equal(manager.events.length, 50);
    const saved = manager.exportState();
    assert.equal(saved.events.length, 50);

    const restarted = makeManager({ eventHistory: true });
    restarted.restoreState(saved);

    assert.deepEqual(restarted.events, saved.events);
    assert.deepEqual(restarted.getStatus().events, saved.events);
  });

  it('starts from an empty history when the saved state carries no usable events', () => {
    for (const saved of [
      { version: 1, accounts: [] },
      { version: 1, accounts: [], events: 'nope' },
      { version: 1, accounts: [], events: [null, 'nope', { at: 'x', type: 'reload' }] },
    ]) {
      const manager = makeManager({ eventHistory: true });
      manager.restoreState(saved);
      assert.deepEqual(
        manager.events,
        Array.isArray(saved.events) ? saved.events.filter(event => event && typeof event === 'object') : [],
        JSON.stringify(saved),
      );
    }
  });

  it('turns the history on and off after construction (the reload path)', () => {
    const manager = makeManager();

    fill(manager, 60);
    assert.equal(manager.events.length, 60);

    manager.setEventHistoryEnabled(true);
    fill(manager, 1);
    assert.equal(manager.events.length, 50, '有効化した後の1件で上限まで切り詰まる');
    assert.equal(manager.exportState().events.length, 50);

    manager.setEventHistoryEnabled(false);
    fill(manager, 5);
    assert.equal(manager.events.length, 55, '無効化したら上限は効かない');
    assert.equal('events' in manager.exportState(), false);
  });
});

// ---------------------------------------------------------------------------
// updateUsage のキャッシュ4分類と totalRequests の意味
// ---------------------------------------------------------------------------

describe('updateUsage / キャッシュ4分類と countRequest', () => {
  const makeUsageManager = () => new AccountManager({
    accounts: [{ id: 'acct_1', type: 'oauth' }],
    now: () => 1000,
  });

  it('キャッシュ4分類を積み上げる', () => {
    const manager = makeUsageManager();
    manager.updateUsage('acct_1', {
      inputTokens: 10,
      outputTokens: 20,
      cacheReadTokens: 99000,
      cacheCreation1hTokens: 1500,
      cacheCreation5mTokens: 300,
      countRequest: true,
    });
    manager.updateUsage('acct_1', {
      inputTokens: 1,
      outputTokens: 2,
      cacheReadTokens: 1000,
      cacheCreation1hTokens: 10,
      cacheCreation5mTokens: 20,
      countRequest: true,
    });

    const { usage } = manager.getStatus().accounts[0];
    assert.equal(usage.totalInputTokens, 11);
    assert.equal(usage.totalOutputTokens, 22);
    assert.equal(usage.totalCacheReadTokens, 100000);
    assert.equal(usage.totalCacheCreation1hTokens, 1510);
    assert.equal(usage.totalCacheCreation5mTokens, 320);
  });

  it('countRequest が真のときだけ totalRequests が増える（1応答＝1件）', () => {
    const manager = makeUsageManager();
    manager.updateUsage('acct_1', { inputTokens: 1, cacheReadTokens: 2, countRequest: true });
    manager.updateUsage('acct_1', { inputTokens: 1, cacheReadTokens: 2, countRequest: true });
    assert.equal(manager.getStatus().accounts[0].usage.totalRequests, 2);
  });

  it('countRequest を落とした呼び出しでは totalRequests が増えない', () => {
    const manager = makeUsageManager();
    // usage が読めなかった要求（usageParse が ok 以外）はここを通る。
    manager.updateUsage('acct_1', { inputTokens: 1 });
    manager.updateUsage('acct_1', { inputTokens: 1, countRequest: false });
    const { usage } = manager.getStatus().accounts[0];
    assert.equal(usage.totalRequests, 0);
    assert.equal(usage.totalInputTokens, 2, 'トークンは countRequest と無関係に積む');
  });

  it('lastUsed は countRequest の真偽にかかわらず更新する', () => {
    const manager = makeUsageManager();
    manager.updateUsage('acct_1', { inputTokens: 1 });
    assert.equal(manager.getStatus().accounts[0].usage.lastUsed, new Date(1000).toISOString());
  });

  it('引数を省略しても壊れない（既存の呼び出し形と後方互換）', () => {
    const manager = makeUsageManager();
    manager.updateUsage('acct_1');
    manager.updateUsage('acct_1', { inputTokens: 10, outputTokens: 20 });
    const { usage } = manager.getStatus().accounts[0];
    assert.equal(usage.totalInputTokens, 10);
    assert.equal(usage.totalCacheReadTokens, 0);
    assert.equal(usage.totalRequests, 0);
  });

  it('3キーを持たない旧い runtime-state.json を読んでも 0 で復元される', () => {
    const manager = makeUsageManager();
    manager.restoreState({
      accounts: [{
        id: 'acct_1',
        usage: { totalInputTokens: 100, totalOutputTokens: 50, totalRequests: 7, lastUsed: null },
      }],
    });
    const { usage } = manager.getStatus().accounts[0];
    assert.equal(usage.totalInputTokens, 100);
    assert.equal(usage.totalCacheReadTokens, 0);
    assert.equal(usage.totalCacheCreation1hTokens, 0);
    assert.equal(usage.totalCacheCreation5mTokens, 0);
  });

  it('新しい3キーを持つ状態は値ごと復元される', () => {
    const original = makeUsageManager();
    original.updateUsage('acct_1', {
      inputTokens: 10,
      cacheReadTokens: 99000,
      cacheCreation1hTokens: 1500,
      cacheCreation5mTokens: 300,
      countRequest: true,
    });
    const restarted = makeUsageManager();
    restarted.restoreState(original.exportState());
    const { usage } = restarted.getStatus().accounts[0];
    assert.equal(usage.totalCacheReadTokens, 99000);
    assert.equal(usage.totalCacheCreation1hTokens, 1500);
    assert.equal(usage.totalCacheCreation5mTokens, 300);
    assert.equal(usage.totalRequests, 1);
  });
});

describe('quota usage freshness (usageUpdatedAt / usageSource)', () => {
  const RESET_5H = '4000000000';
  function freshManager(clock) {
    return new AccountManager({
      accounts: [{ id: 'acct_1', name: 'a@example.com', type: 'oauth' }],
      now: () => clock.value,
    });
  }

  it('records header as the source and the injected clock when a response carries unified utilization', () => {
    const clock = { value: 1_700_000_000_000 };
    const manager = freshManager(clock);
    manager.updateQuota('acct_1', {
      'anthropic-ratelimit-unified-5h-utilization': '0.4',
      'anthropic-ratelimit-unified-5h-reset': RESET_5H,
    });
    const quota = manager.find('acct_1').quota;
    assert.equal(quota.unified5h, 0.4);
    assert.equal(quota.usageSource, 'header');
    assert.equal(quota.usageUpdatedAt, 1_700_000_000_000);
  });

  it('records poll as the source and the injected clock when the Usage API payload is applied', () => {
    const clock = { value: 1_700_000_000_000 };
    const manager = freshManager(clock);
    manager.updateQuota('acct_1', { 'anthropic-ratelimit-unified-5h-utilization': '0.4' });
    clock.value += 5_000;
    manager.applyUsage('acct_1', {
      five_hour: { utilization: 0.5, resets_at: '2096-10-02T07:06:40.000Z' },
    });
    const quota = manager.find('acct_1').quota;
    assert.equal(quota.unified5h, 0.5);
    assert.equal(quota.usageSource, 'poll');
    assert.equal(quota.usageUpdatedAt, 1_700_000_005_000);
  });

  it('keeps the previous values, source and time when a response has no unified utilization', () => {
    const clock = { value: 1_700_000_000_000 };
    const manager = freshManager(clock);
    manager.applyUsage('acct_1', { seven_day: { utilization: 0.3 } });
    clock.value += 60_000;
    manager.updateQuota('acct_1', {});
    manager.updateQuota('acct_1', {
      'anthropic-ratelimit-tokens-limit': '1000',
      'anthropic-ratelimit-unified-status': 'allowed',
    });
    const quota = manager.find('acct_1').quota;
    assert.equal(quota.unified7d, 0.3);
    assert.equal(quota.usageSource, 'poll');
    assert.equal(quota.usageUpdatedAt, 1_700_000_000_000);
  });

  it('drops negative and non-numeric utilization and records a quota-header-rejected event', () => {
    const cases = [
      ['-0.01', -0.01],
      ['abc', 'abc'],
      ['NaN', 'NaN'],
      ['Infinity', 'Infinity'],
      ['x'.repeat(40), 'x'.repeat(32)],
    ];
    for (const [bad, recorded] of cases) {
      const clock = { value: 1_700_000_000_000 };
      const manager = freshManager(clock);
      manager.updateQuota('acct_1', { 'anthropic-ratelimit-unified-7d-utilization': '0.2' });
      clock.value += 1_000;
      manager.updateQuota('acct_1', { 'anthropic-ratelimit-unified-7d-utilization': bad });
      const quota = manager.find('acct_1').quota;
      assert.equal(quota.unified7d, 0.2, `value kept for ${bad}`);
      assert.equal(quota.usageUpdatedAt, 1_700_000_000_000, `time kept for ${bad}`);
      const [event] = manager.getStatus().events;
      assert.deepEqual(event, {
        at: new Date(1_700_000_001_000).toISOString(),
        type: 'quota-header-rejected',
        account: 'acct_1',
        key: 'unified7d',
        value: recorded,
      });
    }
  });

  it('records the same rejected account/key/value at most once per 10 minutes', () => {
    const clock = { value: 1_700_000_000_000 };
    const manager = freshManager(clock);
    const bad = { 'anthropic-ratelimit-unified-5h-utilization': '-1' };
    const rejected = () => manager.getStatus().events.filter(event => event.type === 'quota-header-rejected');
    manager.updateQuota('acct_1', bad);
    clock.value += 9 * 60 * 1000;
    manager.updateQuota('acct_1', bad);
    assert.equal(rejected().length, 1, 'suppressed inside the interval');
    manager.updateQuota('acct_1', { 'anthropic-ratelimit-unified-5h-utilization': '-2' });
    assert.equal(rejected().length, 2, 'a different value is recorded');
    clock.value += 60 * 1000;
    manager.updateQuota('acct_1', bad);
    assert.equal(rejected().length, 3, 'recorded again once 10 minutes have passed');
  });

  it('keeps a utilization above 1 from a 429 and judges the account exhausted', () => {
    const clock = { value: 1_700_000_000_000 };
    const manager = freshManager(clock);
    manager.updateQuota('acct_1', {
      'anthropic-ratelimit-unified-5h-utilization': '1.02',
      'anthropic-ratelimit-unified-5h-reset': RESET_5H,
    }, { atomicUnifiedWindows: true });
    const account = manager.find('acct_1');
    assert.equal(account.quota.unified5h, 1.02);
    assert.equal(account.quota.usageSource, 'header');
    assert.equal(manager.unavailableReason(account)?.type, 'quota_exhausted');
    assert.equal(manager.getStatus().events.some(event => event.type === 'quota-header-rejected'), false);
  });

  it('accepts 0 and values above 1 and rejects negative values in parseRateLimitHeaders', () => {
    const rejected = [];
    const parsed = parseRateLimitHeaders({
      'anthropic-ratelimit-unified-5h-utilization': '0',
      'anthropic-ratelimit-unified-7d-utilization': '1.0000001',
    }, { onInvalid: r => rejected.push(r) });
    assert.equal(parsed.unified5h, 0);
    assert.equal(parsed.unified7d, 1.0000001);
    assert.deepEqual(rejected, []);
    const out = parseRateLimitHeaders({ 'anthropic-ratelimit-unified-5h-utilization': '-0.5' });
    assert.equal('unified5h' in out, false);
  });

  it('does not stamp poll when the Usage API payload only updates scoped weekly limits', () => {
    const clock = { value: 1_700_000_000_000 };
    const manager = freshManager(clock);
    manager.updateQuota('acct_1', { 'anthropic-ratelimit-unified-5h-utilization': '0.4' });
    clock.value += 5_000;
    manager.applyUsage('acct_1', {
      scoped_weekly: [{ key: 'fable', label: 'Fable', utilization: 0.3 }],
    });
    const quota = manager.find('acct_1').quota;
    assert.equal(quota.weeklyScoped.length, 1);
    assert.equal(quota.usageSource, 'header');
    assert.equal(quota.usageUpdatedAt, 1_700_000_000_000);
  });

  it('restores saved state written before the keys existed, and round-trips them once present', () => {
    const clock = { value: 1_700_000_000_000 };
    const legacy = freshManager(clock);
    legacy.restoreState({
      version: 1,
      currentAccount: 'acct_1',
      accounts: [{ id: 'acct_1', status: 'ready', quota: { unified7d: 0.3 }, usage: {} }],
    });
    const restoredLegacy = legacy.find('acct_1').quota;
    assert.equal(restoredLegacy.unified7d, 0.3);
    assert.equal(restoredLegacy.usageUpdatedAt, null);
    assert.equal(restoredLegacy.usageSource, null);

    const writer = freshManager(clock);
    writer.applyUsage('acct_1', { seven_day: { utilization: 0.3 } });
    const saved = JSON.parse(JSON.stringify(writer.exportState()));
    const reader = freshManager(clock);
    reader.restoreState(saved);
    assert.equal(reader.find('acct_1').quota.usageSource, 'poll');
    assert.equal(reader.find('acct_1').quota.usageUpdatedAt, 1_700_000_000_000);

    saved.accounts[0].quota.usageSource = 'bogus';
    const strict = freshManager(clock);
    strict.restoreState(saved);
    assert.equal(strict.find('acct_1').quota.usageSource, null);
  });

  it('exposes both keys on every account in getStatus()', () => {
    const clock = { value: 1_700_000_000_000 };
    const manager = freshManager(clock);
    let quota = manager.getStatus().accounts[0].quota;
    assert.equal(Object.hasOwn(quota, 'usageUpdatedAt'), true);
    assert.equal(Object.hasOwn(quota, 'usageSource'), true);
    assert.equal(quota.usageUpdatedAt, null);
    manager.updateQuota('acct_1', { 'anthropic-ratelimit-unified-7d-utilization': '0.6' });
    quota = manager.getStatus().accounts[0].quota;
    assert.equal(quota.usageSource, 'header');
    assert.equal(quota.usageUpdatedAt, 1_700_000_000_000);
  });
});

describe('setStateListener', () => {
  const twoAccounts = () => [
    { id: 'acct_1', name: 'one', credentialRevision: 'rev-1' },
    { id: 'acct_2', name: 'two', credentialRevision: 'rev-2' },
  ];

  it('calls the listener with the ledger row after each state change, once per call', () => {
    const manager = new AccountManager({ accounts: twoAccounts(), now: () => 1_700_000_000_000 });
    const calls = [];
    manager.setStateListener((account, details) => {
      calls.push({ account, details, status: account.status, errorReason: account.errorReason });
    });

    manager.markError('acct_1', 'oauth_refresh_failed', null, { cause: 'invalid_grant' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].account, manager.find('acct_1'), 'the row itself, not a copy');
    assert.equal(calls[0].details, undefined);
    assert.equal(calls[0].status, 'error', 'called after the row was changed');
    assert.equal(calls[0].errorReason.cause, 'invalid_grant');

    manager.markCredentialRefreshDeferred('acct_2', 30);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].account, manager.find('acct_2'));
    assert.equal(calls[1].status, 'throttled');

    manager.markAuthenticated('acct_1');
    assert.equal(calls.length, 3);
    assert.equal(calls[2].account, manager.find('acct_1'));
    assert.equal(calls[2].errorReason, null);
  });

  it('reports every row after a reload and flags only the accounts whose credential changed', () => {
    const manager = new AccountManager({ accounts: twoAccounts(), now: () => 1_700_000_000_000 });
    const calls = [];
    manager.setStateListener((account, details) => calls.push({ id: account.id, account, details }));

    const changed = manager.replaceAccounts([
      { id: 'acct_1', name: 'one', credentialRevision: 'rev-1b' },
      { id: 'acct_2', name: 'two', credentialRevision: 'rev-2' },
      { id: 'acct_3', name: 'three', credentialRevision: 'rev-3' },
    ]);

    assert.deepEqual(changed, ['acct_1']);
    assert.deepEqual(calls.map(call => [call.id, call.details]), [
      ['acct_1', { credentialChanged: true }],
      ['acct_2', { credentialChanged: false }],
      ['acct_3', { credentialChanged: false }],
    ]);
    for (const call of calls) {
      assert.equal(call.account, manager.find(call.id), 'the rows of the new ledger');
    }
  });

  it('keeps the ledger change and the caller intact when the listener throws', () => {
    const manager = new AccountManager({ accounts: twoAccounts(), now: () => 1_700_000_000_000 });
    let calls = 0;
    manager.setStateListener(() => {
      calls += 1;
      throw new Error('listener failure');
    });

    assert.doesNotThrow(() => manager.markError('acct_1', 'oauth_refresh_failed', null, { cause: 'invalid_grant' }));
    assert.equal(manager.find('acct_1').status, 'error');
    assert.equal(manager.events[0].type, 'account-error');
    assert.doesNotThrow(() => manager.markCredentialRefreshRateLimited('acct_2', 60));
    assert.equal(manager.find('acct_2').status, 'throttled');
    assert.doesNotThrow(() => manager.markAuthenticated('acct_1'));
    assert.equal(manager.find('acct_1').status, 'ready');
    let changed;
    assert.doesNotThrow(() => {
      changed = manager.replaceAccounts([{ id: 'acct_1', name: 'one', credentialRevision: 'rev-1b' }]);
    });
    assert.deepEqual(changed, ['acct_1']);
    assert.deepEqual(manager.accounts.map(account => account.id), ['acct_1']);
    assert.equal(calls, 4);
  });

  it('calls nothing without a listener, and a non-function clears it', () => {
    const manager = new AccountManager({ accounts: twoAccounts(), now: () => 1_700_000_000_000 });
    let calls = 0;
    manager.setStateListener(() => {
      calls += 1;
    });
    manager.setStateListener('not a function');
    manager.markError('acct_1', 'account_error');
    manager.markAuthenticated('acct_1');
    assert.equal(calls, 0);
  });
});

// The login expiry the refresh hooks hand to the ledger, shown on each account row
// of getStatus(). The values are made-up numbers, not anyone's real expiry.
describe('login expiry on the status rows', () => {
  const oauthOnly = (extra = {}) => new AccountManager({
    accounts: [{ id: 'acct', name: 'one', type: 'oauth', ...extra }],
    now: () => 1_700_000_000_000,
  });
  const expiryOf = manager => manager.getStatus().accounts[0].loginExpiry;

  it('is shown only for the accounts the rotator refreshes', () => {
    const manager = new AccountManager({
      accounts: [
        { id: 'acct_oauth', name: 'oauth one', type: 'oauth' },
        { id: 'acct_key', name: 'key one', type: 'apikey' },
        { id: 'current', name: 'live one', type: 'oauth' },
        { id: 'acct_live', name: 'live two', type: 'oauth', credentialSource: 'claude-code-current' },
      ],
      now: () => 1_700_000_000_000,
    });
    const rows = manager.getStatus().accounts;
    assert.deepEqual(rows[0].loginExpiry, { state: 'unknown', at: null });
    for (const row of rows.slice(1)) assert.equal('loginExpiry' in row, false, row.id);
  });

  it('shows a reported expiry as an ISO time', () => {
    const manager = oauthOnly();
    manager.noteLoginExpiry('acct', 2000000000000);
    assert.deepEqual(expiryOf(manager), { state: 'known', at: '2033-05-18T03:33:20.000Z', daysLeft: 3472, expiringSoon: false });
  });

  it('says "none" for a refresh without an expiry, and keeps a known expiry over values it cannot use', () => {
    const manager = oauthOnly();
    manager.noteLoginExpiry('acct', null);
    assert.deepEqual(expiryOf(manager), { state: 'none', at: null });
    manager.noteLoginExpiry('acct', 2000000000000);
    assert.deepEqual(expiryOf(manager), { state: 'known', at: '2033-05-18T03:33:20.000Z', daysLeft: 3472, expiringSoon: false });
    for (const value of [null, NaN, 0, -5, Infinity, '2000000000000', 9e15, 8640000000000001]) {
      manager.noteLoginExpiry('acct', value);
      assert.deepEqual(expiryOf(manager), { state: 'known', at: '2033-05-18T03:33:20.000Z', daysLeft: 3472, expiringSoon: false }, String(value));
    }
  });

  it('forgets the expiry when a reload brings a changed credential, and keeps it otherwise', () => {
    const changed = oauthOnly({ credentialRevision: 'rev-1' });
    changed.noteLoginExpiry('acct', 2000000000000);
    changed.replaceAccounts([{ id: 'acct', name: 'one', type: 'oauth', credentialRevision: 'rev-2' }]);
    assert.deepEqual(expiryOf(changed), { state: 'unknown', at: null });

    const same = oauthOnly({ credentialRevision: 'rev-1' });
    same.noteLoginExpiry('acct', 2000000000000);
    same.replaceAccounts([{ id: 'acct', name: 'one', type: 'oauth', credentialRevision: 'rev-1' }]);
    assert.deepEqual(expiryOf(same), { state: 'known', at: '2033-05-18T03:33:20.000Z', daysLeft: 3472, expiringSoon: false });
  });

  it('is not saved in the runtime state', () => {
    const manager = oauthOnly();
    manager.noteLoginExpiry('acct', 2000000000000);
    assert.equal(JSON.stringify(manager.exportState()).includes('loginExpir'), false);
  });

  it('ignores an id that is not in the ledger and accepts the last time a Date can hold', () => {
    const manager = oauthOnly();
    const before = JSON.stringify(manager.getStatus());
    assert.doesNotThrow(() => manager.noteLoginExpiry('acct_missing', 2000000000000));
    assert.equal(JSON.stringify(manager.getStatus()), before);
    manager.noteLoginExpiry('acct', 8640000000000000);
    assert.deepEqual(expiryOf(manager), { state: 'known', at: '+275760-09-13T00:00:00.000Z', daysLeft: 99980324, expiringSoon: false });
  });

  it('gives the whole days left and marks an expiry within 7 days, or passed, as expiring soon', () => {
    const DAY = 24 * 60 * 60_000;
    const now = 1_700_000_000_000;
    assert.equal(LOGIN_EXPIRY_SOON_MS, 7 * DAY);
    const cases = [
      [now + 30 * DAY, 30, false],
      [now + 7 * DAY + 1, 7, false],
      [now + 7 * DAY, 7, true],
      [now + 2.5 * DAY, 2, true],
      [now + 1, 0, true],
      [now - 1, -1, true],
      [now - 3 * DAY, -3, true],
    ];
    for (const [at, daysLeft, expiringSoon] of cases) {
      const manager = oauthOnly();
      manager.noteLoginExpiry('acct', at);
      assert.deepEqual(expiryOf(manager), {
        state: 'known', at: new Date(at).toISOString(), daysLeft, expiringSoon,
      }, String(at - now));
    }
    assert.deepEqual(expiryOf(oauthOnly()), { state: 'unknown', at: null });
  });

  it('comes last on the row, after the keys the row already had', () => {
    assert.deepEqual(Object.keys(oauthOnly().getStatus().accounts[0]), [
      'id', 'name', 'type', 'accountUuid', 'status', 'quota', 'usage', 'rateLimitedUntil', 'unavailableReason',
      'loginExpiry',
    ]);
  });
});
