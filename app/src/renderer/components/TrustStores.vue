<script setup lang="ts">
// The places that can trust the local CA, with an action for each (TLS-3).
// The slot has the rows before them.
import type { StoreStatus } from '@shared/rpc/StoreStatus'
import { useIntegrationStore } from '../stores/integration'
import { text } from '../text'
import StatusRow from './StatusRow.vue'

const integration = useIntegrationStore()
const t = text.system
/** The helper changes this store together with the system store, so one button is sufficient. */
const follows = ({ store, state }: StoreStatus): boolean =>
  store === 'firefox-policy' && integration.trust?.stores.find((s) => s.store === 'system')?.state === state
const marks = { trusted: 'ok', 'not-trusted': 'bad', 'needs-certutil': 'bad', 'not-needed': 'off', unavailable: 'off' } as const
</script>

<template>
  <ul class="divide-y divide-default rounded-lg border border-default">
    <slot />
    <StatusRow
      v-for="s in integration.trust?.stores"
      :key="s.store"
      :mark="marks[s.state]"
      :label="t.stores[s.store]"
      :detail="follows(s) ? t.withSystem(t.trust[s.state]) : [t.trust[s.state], s.detail].filter(Boolean).join(': ')"
      :error="integration.errors[s.store]"
    >
      <UButton
        v-if="marks[s.state] !== 'off' && !follows(s)"
        color="neutral"
        :variant="s.state === 'trusted' ? 'ghost' : 'outline'"
        :disabled="integration.busy"
        :label="s.state === 'trusted' ? t.untrust : t.trustAction"
        :aria-label="(s.state === 'trusted' ? t.untrustNamed : t.trustNamed)(t.stores[s.store])"
        @click="integration.setTrust(s.store, s.state !== 'trusted')"
      />
    </StatusRow>
  </ul>
</template>
