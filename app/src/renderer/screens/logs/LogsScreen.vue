<script setup lang="ts">
// Logs of the app and the router (LOG-1).
import LogViewer from '../../components/LogViewer.vue'
import ScreenHeader from '../../components/ScreenHeader.vue'
import { text } from '../../text'

defineProps<{ source?: string }>()
</script>

<template>
  <ScreenHeader :title="text.logs.title" />
  <LogViewer
    :project="null"
    :start="source"
  />
</template>
