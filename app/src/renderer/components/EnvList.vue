<script setup lang="ts">
// Environment variables: a list, with a form to add or change one (PROC-14).
import { ref } from 'vue'
import { ENV_NAME, type EnvList } from '@shared/project'
import { text } from '../text'
import SettingList from './SettingList.vue'

const props = defineProps<{ label: string; name: string; hint?: string; list: EnvList; save: (list: EnvList) => Promise<boolean> }>()
const t = text.env

const empty = { name: '', value: '', secret: false }
const draft = ref({ ...empty })
/** The entry that the form changes. Null: the form adds an entry. */
const editing = ref<number | null>(null)
const error = ref<string | null>(null)

function edit(index: number | null): void {
  editing.value = index
  draft.value = { ...(index === null ? empty : props.list[index]!) }
  error.value = null
}

async function commit(): Promise<boolean> {
  const entry = { ...draft.value, name: draft.value.name.trim() }
  const at = editing.value
  if (!ENV_NAME.test(entry.name)) error.value = t.badName
  else if (props.list.some((v, i) => i !== at && v.name === entry.name)) error.value = t.duplicate(entry.name)
  else if (await props.save(at === null ? [...props.list, entry] : props.list.map((v, i) => (i === at ? entry : v)))) {
    edit(null)
    return true
  }
  return false
}

async function remove(index: number): Promise<void> {
  if (await props.save(props.list.filter((_, i) => i !== index))) edit(null)
}

/** Takes over an entry that the user typed but did not add. False if it is not valid. */
const flush = (): Promise<boolean> => (draft.value.name.trim() || draft.value.value ? commit() : Promise.resolve(true))
defineExpose({ flush })
</script>

<template>
  <SettingList
    :name="name"
    :label="label"
    :hint="hint"
    :error="error"
  >
    <li
      v-for="(v, i) in list"
      :key="v.name"
      class="flex items-center gap-3 py-1 pr-1.5 pl-3 font-mono text-xs"
      :class="{ 'bg-elevated': editing === i }"
    >
      <span class="w-48 shrink-0 break-words select-text max-[60rem]:w-36">{{ v.name }}</span>
      <span
        v-if="v.secret"
        class="min-w-0 flex-1 text-muted"
        role="img"
        :aria-label="t.hidden"
      >••••••••</span>
      <span
        v-else
        class="min-w-0 flex-1 break-all text-muted select-text"
      >{{ v.value }}</span>
      <UButton
        color="neutral"
        variant="ghost"
        icon="i-lucide-pencil"
        :aria-label="t.editNamed(v.name)"
        @click="edit(i)"
      />
      <UButton
        color="neutral"
        variant="ghost"
        icon="i-lucide-trash-2"
        :aria-label="t.removeNamed(v.name)"
        @click="remove(i)"
      />
    </li>
    <template #add>
      <form
        class="flex flex-wrap items-center gap-2"
        @submit.prevent="commit"
      >
        <UInput
          v-model="draft.name"
          class="w-48 max-[60rem]:w-32"
          spellcheck="false"
          autocomplete="off"
          :placeholder="t.name"
          :aria-label="t.name"
        />
        <UInput
          v-model="draft.value"
          class="min-w-40 flex-1"
          spellcheck="false"
          autocomplete="off"
          :type="draft.secret ? 'password' : 'text'"
          :placeholder="t.value"
          :aria-label="t.value"
        />
        <UCheckbox
          v-model="draft.secret"
          :label="t.secret"
        />
        <UButton
          type="submit"
          color="neutral"
          variant="outline"
          :label="editing === null ? text.common.add : text.common.save"
          :disabled="!draft.name.trim()"
        />
        <UButton
          v-if="editing !== null"
          color="neutral"
          variant="ghost"
          :label="text.common.cancel"
          @click="edit(null)"
        />
      </form>
      <p
        v-if="draft.secret || list.some((v) => v.secret)"
        class="mt-1.5 px-1.5 text-xs text-muted"
      >
        {{ t.secretHint }}
      </p>
    </template>
  </SettingList>
</template>
