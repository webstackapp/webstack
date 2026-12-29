<script setup lang="ts">
// Git is not on this computer (GIT-1).
import { text } from '../text'
</script>

<template>
  <p>
    {{ text.git.notInstalled }}
    <a
      class="text-primary underline"
      target="_blank"
      :href="text.git.installPage"
    >{{ text.git.howToInstall }}</a>
  </p>
</template>
