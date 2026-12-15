# archiveo

<!-- independence:begin -->
## Stands alone
A repo stands on its own. It never imports, links to, clones, fetches or depends on another repo, and never looks for one on disk. It may be handed a library or a data folder by whoever runs it (an argument, or an environment variable with no default), and without it refuses or states the gap. Never copy another repo's code or data in to satisfy this: that is the owner's call. The independence check in CI fails a change that adds such a link; a repo that still has links carries them in a recorded list that may only shrink, and says it is not yet independent.
<!-- independence:end -->
