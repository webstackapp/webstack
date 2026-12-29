<script setup lang="ts">
// The branch, the changes, and the commits that are not the same as upstream (GIT-4).
import { computed } from 'vue'
import type { GitState } from '@shared/git'
import { text } from '../text'

const props = defineProps<{ state: GitState }>()
const t = text.git

const name = computed(() => props.state.branch ?? (props.state.commit ? t.detached(props.state.commit) : t.noCommit))
const marks = computed(() => {
  const { ahead, behind, changes } = props.state
  return [
    ...(changes ? [{ icon: 'i-lucide-pencil', n: changes, title: t.changes(changes) }] : []),
    ...(ahead ? [{ icon: 'i-lucide-arrow-up', n: ahead, title: t.ahead(ahead) }] : []),
    ...(behind ? [{ icon: 'i-lucide-arrow-down', n: behind, title: t.behind(behind) }] : []),
  ]
})
</script>

<template>
  <span
    v-if="state.problem"
    class="text-warning"
    :title="state.problem"
  >{{ t.problem }}</span>
  <span
    v-else
    class="inline-flex max-w-full items-center gap-2"
  >
    <span
      class="truncate"
      :title="name"
    >{{ name }}</span>
    <span
      v-for="m in marks"
      :key="m.icon"
      role="img"
      class="inline-flex shrink-0 items-center gap-0.5 text-xs text-muted"
      :title="m.title"
      :aria-label="m.title"
    >
      <UIcon
        class="size-3"
        :name="m.icon"
      />{{ m.n }}
    </span>
  </span>
</template>
