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
 * Audio Capture Worklet — buffers mic audio and posts chunks to main thread.
 * Based on google-gemini/gemini-live-api-examples capture.worklet.js
 */
class AudioCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.bufferSize = 512; // ~32 ms at 16 kHz (Gemini best practice: 20-40 ms)
    this.buffer = new Float32Array(this.bufferSize);
    this.bufferIndex = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;

    const ch = input[0];
    for (let i = 0; i < ch.length; i++) {
      this.buffer[this.bufferIndex++] = ch[i];
      if (this.bufferIndex >= this.bufferSize) {
        this.port.postMessage({ type: 'audio', data: this.buffer.slice() });
        this.bufferIndex = 0;
      }
    }
    return true;
  }
}

registerProcessor('audio-capture-processor', AudioCaptureProcessor);
