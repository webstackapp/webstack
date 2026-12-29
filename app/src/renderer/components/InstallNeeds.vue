<script setup lang="ts">
// Tells the user what else an install puts on the system (PLT-4).
import { VC_RUNTIME_LICENCE } from '@shared/runtimes'
import { text } from '../text'

defineProps<{ needs: string[] }>()
</script>

<template>
  <div v-if="needs.length">
    <p>{{ text.runtimes.needs(needs) }}</p>
    <a
      :href="VC_RUNTIME_LICENCE"
      target="_blank"
      class="text-primary underline"
    >{{ text.runtimes.licence }}</a>
  </div>
</template>
