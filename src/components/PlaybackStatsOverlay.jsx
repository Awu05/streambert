import React, { useEffect, useState } from "react";
import { bufferedAhead, bufferedRanges } from "../web/bufferedRanges";
import { isLowEndPlaybackDevice, screenPixelHeight } from "../web/hlsStart";
import { deviceModel, statsLines } from "../web/playbackStats";

function readPlayer(video, hls, kind, carPlayback) {
  const quality = video.getVideoPlaybackQuality?.();
  const level = hls ? hls.levels?.[hls.currentLevel] : null;
  return {
    kind,
    level: level ? { height: level.height, bitrate: level.bitrate } : null,
    auto: hls ? hls.autoLevelEnabled : undefined,
    estimate: hls?.bandwidthEstimate || 0,
    bufferAhead: bufferedAhead(bufferedRanges(video.buffered, video.duration), video.currentTime),
    dropped: quality?.droppedVideoFrames || 0,
    frames: quality?.totalVideoFrames || 0,
    lowEnd: isLowEndPlaybackDevice(),
    screenHeight: screenPixelHeight(),
    model: deviceModel(navigator.userAgent),
    carPlayback,
    currentTime: video.currentTime,
    paused: video.paused,
  };
}

// Updates itself once a second, so the player doesn't re-render for it.
export default function PlaybackStatsOverlay({ videoRef, hlsRef, statsRef, kind, carPlayback }) {
  const [lines, setLines] = useState([]);
  useEffect(() => {
    const update = () => {
      const video = videoRef.current;
      const stats = statsRef.current;
      if (video && stats) setLines(statsLines(stats.snapshot(), readPlayer(video, hlsRef.current, kind, carPlayback)));
    };
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [videoRef, hlsRef, statsRef, kind, carPlayback]);
  return (
    <div className="web-player-stats" data-testid="playback-stats">
      {lines.map(([label, value], index) => (
        <div key={index}><span>{label}</span> {value}</div>
      ))}
    </div>
  );
}
