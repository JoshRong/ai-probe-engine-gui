<script setup lang="ts">
import { computed } from "vue";

const props = defineProps<{ label?: string; value: unknown; expanded?: boolean }>();
const entries = computed(() => props.value !== null && typeof props.value === "object"
  ? Object.entries(props.value) : undefined);
</script>

<template>
  <details v-if="entries" class="json-branch" :open="expanded">
    <summary>{{ label ? label + ': ' : '' }}{{ Array.isArray(value) ? '[' + entries.length + ']' : '{' + entries.length + '}' }}</summary>
    <JsonValue v-for="[key, item] in entries" :key="key" :label="key" :value="item" />
  </details>
  <div v-else class="json-leaf"><strong v-if="label">{{ label }}: </strong>{{ JSON.stringify(value) }}</div>
</template>
