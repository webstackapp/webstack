<script setup lang="ts">
import AppDialog from '../../components/AppDialog.vue'
import InstallNeeds from '../../components/InstallNeeds.vue'
import { text } from '../../text'

defineProps<{ name: string; restarts: string[]; needs: string[]; expired: boolean }>()
defineEmits<{ close: []; confirm: [] }>()
const t = text.runtimes
</script>

<template>
  <AppDialog
    :title="t.confirmTitle(name)"
    @close="$emit('close')"
  >
    <p v-if="restarts.length">
      {{ t.restarts(restarts) }}
    </p>
    <InstallNeeds :needs="needs" />
    <p v-if="expired">
      {{ t.expired }}
    </p>
    <!-- Cancel is first, so it gets the focus. -->
    <template #footer>
      <UButton
        color="neutral"
        variant="outline"
        :label="text.common.cancel"
        @click="$emit('close')"
      />
      <UButton
        :label="t.install"
        @click="$emit('confirm')"
      />
    </template>
  </AppDialog>
</template>
