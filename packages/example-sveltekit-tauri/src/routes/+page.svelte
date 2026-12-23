<script lang="ts">
  import AppAuth from '$lib/AppAuth.svelte'
  import AuthPanel from '$lib/AuthPanel.svelte'
</script>

<h1 class="example-title">Authentication</h1>
<p class="mb-6"><a class="example-button" href="/chatgpt">Connect ChatGPT</a></p>
<AppAuth><AuthPanel /></AppAuth>
