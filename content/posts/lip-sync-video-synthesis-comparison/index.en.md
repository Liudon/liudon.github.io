---
title: "2026 Lip-Sync Video Synthesis Comparison: Deploying & Testing Wav2Lip, Video-ReTalking, and MuseTalk"
slug: "lip-sync-video-synthesis-comparison"
date: 2026-06-17T15:45:03+08:00
lastmod: 2026-09-09T00:00:00+08:00
draft: false
description: "A hands-on comparison of Wav2Lip (Easy-Wav2Lip + GFPGAN), Video-ReTalking, and MuseTalk on an RTX 4090, analyzing deployment difficulty, inference speed, visual quality, and best-fit scenarios."
summary: "Deploying and benchmarking three open-source lip-sync video synthesis solutions — Wav2Lip, Video-ReTalking, and MuseTalk — on an AutoDL RTX 4090, with side-by-side video results and selection advice."
tags:
  - "Wav2Lip"
  - "VideoReTalking"
  - "MuseTalk"
  - "Lip Sync"
  - "AI Video"
keywords:
  - "Wav2Lip"
  - "Easy-Wav2Lip"
  - "Video-ReTalking"
  - "VideoReTalking"
  - "MuseTalk"
  - "MuseTalk vs Wav2Lip"
  - "lip sync"
  - "lip-sync video synthesis"
  - "AI talking head"
  - "digital human"
  - "GFPGAN"
---

A friend needed a talking-head video synthesis pipeline, so I spent some time researching the two core capabilities required: [voice cloning]({{< relref path="/posts/voice-cloning-solution-comparison" lang="en" >}}) and lip-sync video synthesis.

In the previous post, we covered voice cloning. Today, let's look at how to implement lip-sync video synthesis.

## Summary

| Solution | Deployment Difficulty | Inference Speed | Visual Quality | Best For |
| --- | --- | --- | --- | --- |
| Wav2Lip / Easy-Wav2Lip | Medium | Fastest in Fast mode; slowest in Enhanced mode | Fair — mouth and face tend to blur; can add **GFPGAN** post-processing | Quick prototyping and low-cost batch testing |
| Video-ReTalking | High | Moderate to slow | Good — includes built-in face enhancement | High-quality offline video synthesis |
| MuseTalk | High | Fast | Best in this benchmark | Digital humans, real-time or near-real-time lip-sync driving |

Based on these tests, if you just want to validate a pipeline quickly, Wav2Lip / Easy-Wav2Lip has the lowest barrier and cost. If final visual quality matters more, Video-ReTalking is worth considering. If you want the best balance between speed and visual quality, **MuseTalk** is currently the most recommended option.

## Deployment & Testing

> All tests below were conducted on [AutoDL](https://autodl.com/).

Test machine specifications:

```text
GPU:  1x RTX 4090 (24GB)
CPU:  16 vCPU Intel(R) Xeon(R) Platinum 8352V CPU @ 2.10GHz
RAM:  120GB
Disk: System disk: 30GB
      Data disk: Free 50GB SSD / Paid 0GB
```

**Cost-saving tip:**

> AutoDL supports both normal GPU boot and GPU-less ("no-GPU") boot modes. GPU-less mode costs only ¥0.1/hour (~$0.014/hour), so use it while installing dependencies and downloading models, then switch back to normal GPU mode for actual inference tests.

### Wav2Lip

Based on the 2020 paper [A Lip Sync Expert Is All You Need for Speech to Lip Generation In the Wild](https://arxiv.org/abs/2008.10010), Wav2Lip is the classic lip-sync baseline with extensive documentation and community adoption.

Repositories:

- [https://github.com/Rudrabha/Wav2Lip](https://github.com/Rudrabha/Wav2Lip)
- [https://github.com/anothermartz/Easy-Wav2Lip](https://github.com/anothermartz/Easy-Wav2Lip)

For this evaluation, I deployed and tested **Easy-Wav2Lip**.

#### Deployment & Verification

1. Create a virtual environment

```bash
conda create -n wav2lip python=3.10 -y
conda activate wav2lip
```

2. Clone the repository

```bash
git clone https://github.com/anothermartz/Easy-Wav2Lip.git
cd Easy-Wav2Lip
```

3. Install dependencies

```bash
pip install -r requirements.txt
```

4. Download model weights

```bash
python install.py
```

5. Run a synthesis test

```bash
python inference.py \
    --checkpoint_path checkpoints/Wav2Lip.pth \
    --face input.mp4 \
    --audio input.wav \
    --outfile output.mp4 \
    --out_height 1608
```

The default output resolution is fairly low, so you can pass `--out_height` to set the target height — here I matched the original video height to preserve output resolution as much as possible.

Easy-Wav2Lip offers three quality modes:

| Mode | Description | Speed | Quality |
| --- | --- | --- | --- |
| **Fast** | Vanilla Wav2Lip | Fastest | Basic |
| **Improved** | Wav2Lip + feathered mouth mask | Fast | Better — reduces blocky seams around the mouth |
| **Enhanced** | Wav2Lip + mask + GFPGAN super-resolution | Slow | Best — significantly sharper facial detail |

Measured execution times:

```text
# Without --quality (defaults to Fast)
real    0m23.950s
user    1m13.251s
sys     1m1.965s

# With --quality Enhanced
real    13m55.324s
user    196m45.613s
sys     6m58.818s
```

In practice, selecting **Improved** or **Enhanced** actually produced worse visual results than **Fast** on my test clip, and switching to the **Wav2Lip_GAN.pth** checkpoint did not improve quality either.

Because the default output shows noticeable mouth blur and jitter, you can run **GFPGAN** separately as a face-enhancement post-processing step:

1. Install **GFPGAN**

```bash
git clone https://github.com/TencentARC/GFPGAN.git
cd GFPGAN
pip install -r requirements.txt
python setup.py develop
```

2. Extract video frames

```bash
mkdir -p /tmp/wav2lip_frames /tmp/wav2lip_enhanced
ffmpeg -i output.mp4 /tmp/wav2lip_frames/%05d.png
```

3. Enhance frames with GFPGAN

```bash
python inference_gfpgan.py \
    -i /tmp/wav2lip_frames \
    -o /tmp/wav2lip_enhanced \
    -v 1.4 \
    -s 2 \
    --bg_upsampler none
```

4. Reassemble the video (keeping the original audio track)

```bash
ffmpeg -framerate 25 -i /tmp/wav2lip_enhanced/restored_imgs/%05d.png \
    -i output.mp4 \
    -map 0:v -map 1:a \
    -c:v libx264 -crf 18 output_enhanced.mp4
```

5. Clean up temporary files

```bash
rm -rf /tmp/wav2lip_frames /tmp/wav2lip_enhanced
```

### Video-ReTalking

Based on the 2022 paper [Audio-based Lip Synchronization for Talking Head Video Editing In the Wild](https://arxiv.org/abs/2211.14758), Video-ReTalking is a lip-sync and facial expression editing framework proposed by researchers from Xidian University, Tencent AI Lab, Tsinghua University, and collaborators.

Repository: [https://github.com/opentalker/video-retalking](https://github.com/opentalker/video-retalking)

#### Deployment & Verification

1. Install system dependencies

```bash
sudo apt update
sudo apt install -y git wget curl build-essential cmake ffmpeg
nvidia-smi
conda --version
```

2. Clone the repository

```bash
cd ~
git clone https://github.com/OpenTalker/video-retalking.git --recursive
cd video-retalking
```

3. Create an environment and install dependencies

```bash
conda create -n video_retalking python=3.8 -y
conda activate video_retalking

pip install torch==2.0.1 torchvision==0.15.2 torchaudio==2.0.2 \
    --index-url https://download.pytorch.org/whl/cu118

pip install -r requirements.txt
```

4. Download model weights

```bash
cd ~/video-retalking
mkdir -p checkpoints
cd checkpoints

BASE=https://github.com/vinthony/video_retalking/releases/download/v0.0.1

for f in \
  30_net_gen.pth \
  BFM.zip \
  DNet.pt \
  ENet.pth \
  expression.mat \
  face3d.pth \
  GFPGANv1.3.pth \
  GPEN-BFR-512.pth \
  LNet.pth \
  ParseNet-latest.pth \
  RetinaFace-R50.pth \
  shape_predictor_68_face_landmarks.dat
do
  wget -c "$BASE/$f"
done

unzip -o BFM.zip -d BFM
rm BFM.zip
```

The weights total roughly 4GB. Missing any single file will likely cause an error during checkpoint loading.

5. Run a synthesis test

```bash
python3 inference.py \
  --face input.mp4 \
  --audio input.wav \
  --outfile ./result.mp4
```

Measured execution time:

```text
real    6m13.248s
user    11m8.239s
sys     1m17.590s
```

### MuseTalk

Based on the 2024 paper [Real-Time High Quality Lip Synchronization with Latent Space Inpainting](https://arxiv.org/abs/2410.10122v2), MuseTalk is an open-source real-time high-quality lip-sync model released by Tencent Music Lyra Lab (`TMElyralab`).

It performs inpainting in latent space, and v1.5 brings noticeable improvements in both visual sharpness and lip-sync accuracy over earlier releases.

Repository: [https://github.com/TMElyralab/MuseTalk](https://github.com/TMElyralab/MuseTalk)

#### Deployment & Verification

1. Install system dependencies

```bash
nvidia-smi
conda --version
sudo apt update
sudo apt install -y git ffmpeg build-essential
```

2. Create a Conda environment

```bash
conda create -n musetalk python=3.10 -y
conda activate musetalk

pip install torch==2.0.1 torchvision==0.15.2 torchaudio==2.0.2 \
    --index-url https://download.pytorch.org/whl/cu118
```

3. Clone the repository and install dependencies

```bash
git clone https://github.com/TMElyralab/MuseTalk.git
cd MuseTalk

pip install -r requirements.txt
pip install --no-cache-dir -U openmim
mim install mmengine
mim install "mmcv==2.0.1"
mim install "mmdet==3.1.0"
mim install "mmpose==1.1.0"
pip install munkres json_tricks xtcocotools
```

4. Configure FFmpeg

```bash
export FFMPEG_PATH=$(which ffmpeg)
echo 'export FFMPEG_PATH=$(which ffmpeg)' >> ~/.bashrc
source ~/.bashrc
```

5. Download model weights

```bash
# Optional Hugging Face mirror for users in China:
# export HF_ENDPOINT=https://hf-mirror.com
cd ~/MuseTalk

hf download TMElyralab/MuseTalk --local-dir models/
hf download stabilityai/sd-vae-ft-mse --local-dir models/sd-vae-ft-mse/
hf download openai/whisper-tiny --local-dir models/whisper/
hf download yzd-v/DWPose --include "dw-ll_ucoco_384.pth" --local-dir models/dwpose/
hf download ByteDance/LatentSync --include "latentsync_syncnet.pt" --local-dir models/syncnet/
hf download afrizalha/musetalk-models \
    --include "face-parse-bisent/79999_iter.pth" \
    --local-dir models/

wget https://download.pytorch.org/models/resnet18-5c106cde.pth \
    -O models/face-parse-bisent/resnet18-5c106cde.pth
```

Your `models/` directory should look roughly like this:

```text
models/
├── musetalk/
├── musetalkV15/
├── syncnet/
├── dwpose/
├── face-parse-bisent/
├── sd-vae-ft-mse/
└── whisper/
```

6. Run a synthesis test

```bash
python -m scripts.inference \
    --inference_config configs/inference/my_task.yaml \
    --result_dir results/my_output \
    --unet_model_path models/musetalkV15/unet.pth \
    --unet_config models/musetalkV15/musetalk.json \
    --version v15 \
    --use_float16
```

The output video is saved under `results/my_output/`.

Measured execution time:

```text
real    2m54.050s
user    8m12.693s
sys     0m59.808s
```

## Output Comparison

*The test videos below retain the original footage and audio used during benchmarking.*

### Wav2Lip

{{< video src="wav2lip.mp4" >}}

### Wav2Lip + GFPGAN Face Enhancement

{{< video src="wav2lip_gfpgan.mp4" >}}

### Video-ReTalking

{{< video src="video-retalking.mp4" >}}

### MuseTalk

{{< video src="musetalk.mp4" >}}

Based on the test footage, **MuseTalk** delivered the best visual quality, followed by **Video-ReTalking** (which still shows faint mouth jitter). **Wav2Lip** ranked last with the most noticeable jitter, though post-processing with **GFPGAN** helps improve facial sharpness.

In terms of synthesis speed, from fastest to slowest: **Wav2Lip Fast → MuseTalk → Video-ReTalking → Wav2Lip Enhanced**.

## MuseTalk vs. Wav2Lip: Which Should You Choose?

If you only need to validate a workflow quickly or run low-cost batch experiments, **Wav2Lip** still has a clear advantage: in this RTX 4090 test, Fast mode finished a single run in about **24 seconds**. If you care more about final image sharpness, mouth stability, and overall visual fidelity, **MuseTalk** should be your first choice — in the same test pass, it took about **2 minutes 54 seconds** and produced noticeably better visual quality than Wav2Lip.

These numbers are not absolute cross-project benchmarks. Actual speed and quality depend on the input video, audio duration, resolution, quality presets, and hardware setup; the comparison here reflects only the AutoDL RTX 4090 environment and test footage described above.

## Conclusion

Overall, **MuseTalk** achieved the best balance of speed and visual quality in these tests and is currently the solution I most recommend exploring further among the three.

If you want to see how voice cloning and lip-sync synthesis come together into an end-to-end talking-head video workflow, check out my talking-head short-video remix tool [VideoRemaker](/posts/video-remaker-talking-head-video/) (in Chinese).
