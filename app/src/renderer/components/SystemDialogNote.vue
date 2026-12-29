<script setup lang="ts">
// Tells the user to look for a dialog of the system while an action waits for
// it. Most actions need no dialog and end at once, so the text shows later.
import { onUnmounted, ref, watch } from 'vue'
import { useIntegrationStore } from '../stores/integration'
import { text } from '../text'
import Notice from './Notice.vue'

/** `closed`: also says that the user closed the dialog. */
const props = defineProps<{ closed?: boolean }>()
const DELAY_MS = 700
const CLOSED_MS = 8000
const integration = useIntegrationStore()
const show = ref<string | null>(null)
let timer: number | undefined

watch(
  () => integration.busy,
  (busy) => {
    clearTimeout(timer)
    show.value = null
    if (busy) timer = window.setTimeout(() => (show.value = text.system.dialogOpen), DELAY_MS)
    else if (props.closed && integration.lastClosed) {
      show.value = integration.lastClosed === 'partly' ? text.system.dialogClosedPartly : text.system.dialogClosed
      timer = window.setTimeout(() => (show.value = null), CLOSED_MS)
    }
  },
  { immediate: true },
)
onUnmounted(() => clearTimeout(timer))
</script>

<template>
  <!-- Above the screen and not in it, so no button moves. A click goes through it. -->
  <div
    v-if="show"
    class="pointer-events-none fixed inset-x-0 bottom-20 z-10 mx-auto w-fit max-w-[36rem] rounded-lg bg-default shadow-lg"
  >
    <Notice>
      {{ show }}
    </Notice>
  </div>
</template>
