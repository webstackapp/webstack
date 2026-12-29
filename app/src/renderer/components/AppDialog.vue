<script setup lang="ts">
// A dialog that is open while the component exists. The first control gets the
// focus: a field, or "Cancel".
defineProps<{ title: string; wide?: boolean }>()
defineEmits<{ close: [] }>()
</script>

<template>
  <UModal
    open
    :title="title"
    :close="false"
    :ui="{ content: wide ? 'max-w-3xl' : 'max-w-md', header: 'min-h-12 px-5 py-3 sm:px-5', body: 'space-y-3 px-5 py-4 sm:p-5', footer: 'justify-end gap-2 px-5 py-3 sm:px-5' }"
    @update:open="$emit('close')"
  >
    <template #body>
      <slot />
    </template>
    <template #footer>
      <slot name="footer" />
    </template>
  </UModal>
</template>
