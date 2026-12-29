<script setup lang="ts">
// App settings. Each field saves when it changes.
import { computed } from 'vue'
import ScreenHeader from '../../components/ScreenHeader.vue'
import SectionList from '../../components/SectionList.vue'
import { text } from '../../text'
import { SECTIONS } from './sections'

const props = defineProps<{ section?: string }>()
const t = text.settings
const current = computed(() => SECTIONS.find((s) => s.id === props.section) ?? SECTIONS[0]!)
const items = SECTIONS.map(({ id, label, icon }) => ({ id, label, icon, to: { name: 'settings', params: { section: id } } }))
</script>

<template>
  <ScreenHeader :title="t.title" />
  <SectionList
    :label="t.sectionsLabel"
    :items="items"
    :current="current.id"
  >
    <component :is="current.component" />
  </SectionList>
</template>
