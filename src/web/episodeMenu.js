// The player's episode list: "episodes" shows one season's episodes (the one
// playing marked) under a row that opens "seasons" to pick another season.
// Null when there is nothing to switch to: one season with one episode.
// `episodes` is null while the season loads.
export function episodePanels({
  labels, seasons = [], season, playingSeason, episodes, failed, current,
  isWatched, isUnreleased, onOpen, onSeason, onPick,
}) {
  const several = seasons.length > 1;
  if (!several && !(episodes?.length > 1)) return null;
  const seasonLabel = seasons.find(({ number }) => number === season)?.label;
  const status = failed ? labels.failed
    : episodes === null ? labels.loading
      : episodes.length === 0 ? labels.empty : undefined;
  const episodesMenu = {
    id: "episodes",
    label: labels.episodes,
    status,
    busy: episodes === null && !failed,
    onOpen,
    items: [
      several && { key: "season", label: seasonLabel, submenu: "seasons" },
      ...(episodes || []).map((ep) => {
        const unreleased = isUnreleased(ep);
        return {
          key: `e${ep.episode_number}`,
          label: ep.name ? `${ep.episode_number}. ${ep.name}` : String(ep.episode_number),
          detail: unreleased ? labels.unreleased : isWatched(ep) ? labels.watched : undefined,
          selected: ep.episode_number === current,
          disabled: unreleased,
          onSelect: () => onPick(ep),
        };
      }),
    ].filter(Boolean),
  };
  if (!several) return [episodesMenu];
  const seasonsMenu = {
    id: "seasons",
    label: labels.seasons,
    parent: "episodes",
    items: seasons.map(({ number, label }) => ({
      key: `s${number}`,
      label,
      detail: number === playingSeason ? labels.playing : undefined,
      selected: number === season,
      next: "episodes",
      onSelect: () => onSeason(number),
    })),
  };
  return [episodesMenu, seasonsMenu];
}
