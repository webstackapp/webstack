<script setup lang="ts">
// The licence of the app or the privacy text (APP-36).
import { parseText } from '@shared/about-text'
import AppDialog from '../../components/AppDialog.vue'
import { text } from '../../text'

const props = defineProps<{ title: string; markdown: string }>()
defineEmits<{ close: [] }>()
const blocks = parseText(props.markdown)
</script>

<template>
  <AppDialog
    wide
    :title="title"
    @close="$emit('close')"
  >
    <template
      v-for="(block, i) in blocks"
      :key="i"
    >
      <ul
        v-if="'list' in block"
        class="list-disc space-y-1 pl-5 select-text"
      >
        <li
          v-for="item in block.list"
          :key="item"
        >
          {{ item }}
        </li>
      </ul>
      <p
        v-else
        class="select-text"
      >
        {{ block.text }}
      </p>
    </template>
    <template #footer>
      <UButton
        color="neutral"
        variant="outline"
        :label="text.common.close"
        @click="$emit('close')"
      />
    </template>
  </AppDialog>
</template>
