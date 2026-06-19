// Copyright 2023 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     https://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// This code is for PoC environment only.
// This demo code is not built for production workload.

/**
 * Audio Playback Worklet — queues Float32 PCM and plays through output.
 * Based on google-gemini/gemini-live-api-examples playback.worklet.js
 * Uses offset tracking to avoid slice() allocations on the RT thread.
 */
class PCMPlaybackProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.audioQueue = [];
    this.currentOffset = 0;

    this.port.onmessage = (event) => {
      if (event.data === 'interrupt') {
        this.audioQueue = [];
        this.currentOffset = 0;
      } else if (event.data instanceof Float32Array) {
        this.audioQueue.push(event.data);
      }
    };
  }

  process(inputs, outputs) {
    const output = outputs[0];
    if (!output.length) return true;

    const channel = output[0];
    let idx = 0;

    while (idx < channel.length && this.audioQueue.length > 0) {
      const buf = this.audioQueue[0];
      if (!buf || buf.length === 0) {
        this.audioQueue.shift();
        this.currentOffset = 0;
        continue;
      }
      const copyLen = Math.min(channel.length - idx, buf.length - this.currentOffset);
      for (let i = 0; i < copyLen; i++) {
        channel[idx++] = buf[this.currentOffset++];
      }
      if (this.currentOffset >= buf.length) {
        this.audioQueue.shift();
        this.currentOffset = 0;
      }
    }
    // Fill remaining with silence
    while (idx < channel.length) channel[idx++] = 0;

    return true;
  }
}

registerProcessor('pcm-playback-processor', PCMPlaybackProcessor);
