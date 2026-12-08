# Local memory estimate: the two-model profile

Status: spec 10.9 bullet 1 is **not measured**. This file gives a sourced estimate. It is not a measurement. Measurement on a 32 GB host waits until a model adapter exists. spec.md is unchanged. This follows the owner decision of record of 2026-12-08.

Spec 10.9 bullet 1: "The profile with two local models must operate on a machine with 32 GB of memory, with the two models in memory together."

Retrieved: 2026-12-08. Every figure below is either a file size from a cited source, or arithmetic on one. Assumptions are labelled.

## 1. What is estimated

The profile "Local, two models" (spec 4) has two models in memory together:

- the **triage model**, a small local model. It also runs the gauge (spec 4).
- the **work model**, one model for the propose role and the code role (spec 4).

The estimate covers the weights of both models, the key-value (KV) cache of the work model, and a runtime overhead assumption.

It does not cover the operating system, the coding agent, the engine process, the event store, or any second process.

## 2. Model choice status

The repository does not decide the models. The question went to the Navigator. The answer: the choice stays open.

- Mellum 2.1 is shown here only as a worked example. Spec 4 names it as "a possible work model" (spec.md line 108). It is not the profile's choice.
- The triage model is not named. The repository fixes no size for it. Spec 4 requires only that it differ from the work model (spec.md line 110; spec 10.2 bullet 11).
- Any triage example needs a source URL and the label "candidate, unmeasured".
- No model name goes into `src/profiles.js`. That file compares names and fixes none.

## 3. Work model example: Mellum2.1

Spec 4 says the work model is "an open model with mixture-of-experts architecture". The example below uses JetBrains Mellum2.1, 12B total, 2.5B active, Apache 2.0 [S1][S2].

### 3.1 Architecture (from the official config)

From the `config.json` of the Instruct model [S3]:

| Item | Value |
|---|---|
| Layers | 28 |
| Hidden size | 2304 |
| Attention | 32 query heads, 4 key/value heads, head dimension 128 |
| Experts | 64 per layer, 8 active per token |
| Layer types | 21 sliding-attention layers (window 1024), 7 full-attention layers |
| Maximum positions | 131072 |
| Stored dtype | bfloat16 |
| Vocabulary | 98304 |
| Tied embeddings | no |

### 3.2 Parameter count (derived)

The parameter count is about **12.15 billion**. Two independent derivations give the same value:

- From the stored bytes. The five `.safetensors` shards total 24,300,538,808 bytes [S4]. At 2 bytes per bfloat16 weight, this gives 12.15 B weights. The header bytes of the shards are small and are ignored.
- From the config. Experts: 28 × 64 × 3 × 2304 × 896 = 11.10 B. Attention: 0.59 B. Embeddings and output head: 0.45 B. Router: 0.004 B. Total: 12.15 B.

Mixture of experts does not reduce resident memory. All 12.15 B weights must be in memory, although only 2.5 B are used per token. The "2.5B active" figure does not lower the memory estimate.

### 3.3 Weight file sizes (measured, from the official GGUF repository)

File sizes are as published in the official GGUF repository [S5]. The effective bits per weight is the file size × 8 ÷ 12.15 B. It is an average over all tensors, including tensors kept at higher precision.

| File | Bytes | GB (10^9) | GiB | Effective bits per weight |
|---|---|---|---|---|
| BF16 | 24,311,968,864 | 24.31 | 22.64 | 16.01 |
| Q8_0 | 12,925,416,544 | 12.93 | 12.04 | 8.51 |
| Q6_K | 10,879,833,184 | 10.88 | 10.13 | 7.16 |
| Q4_K_M | 8,071,294,048 | 8.07 | 7.52 | 5.31 |
| MXFP4_MOE | 7,029,535,840 | 7.03 | 6.55 | 4.63 |

Notes:

- The multi-token prediction (MTP) head is used only for speculative decoding. The Q4_K_M file with the MTP head is 8,379,165,888 bytes. That is 0.31 GB more. The base estimate does not include it.
- The launch post says GGUF builds are "coming soon" [S1]. The official GGUF repository lists these files [S5]. Check that the files match the release before any measurement.

### 3.4 Per-type sizes for other models (derived from llama.cpp block layouts)

A model of a size not yet fixed can use these figures. They come from the block sizes in the llama.cpp header [S6]. The header defines `QK_K` = 256 weights per super-block and `K_SCALE_SIZE` = 12 bytes, and stores `ggml_half` as 2 bytes.

| Type | Block | Bytes per block | Bits per weight | GB per 10^9 weights |
|---|---|---|---|---|
| Q8_0 | 32 weights: 2-byte scale + 32 int8 | 34 | 8.5 | 1.0625 |
| Q6_K | 256 weights | 210 | 6.5625 | 0.8203 |
| Q5_K | 256 weights | 176 | 5.5 | 0.6875 |
| Q4_K | 256 weights | 144 | 4.5 | 0.5625 |

Q4_K_M mixes Q4_K and Q6_K tensors and keeps some tensors at higher precision. For Mellum2.1, the measured file size in 3.3 is used, not the per-type figure.

### 3.5 KV cache (estimate, f16 cache assumed)

Per token, each full-attention layer stores K and V: 2 × 4 heads × 128 × 2 bytes = 2,048 bytes. Each sliding-attention layer stores at most 1024 tokens.

| Context (tokens) | Full layers (7) | Sliding layers (21) | Total |
|---|---|---|---|
| 8,192 | 0.117 GB | 0.044 GB | 0.16 GB |
| 32,768 | 0.470 GB | 0.044 GB | 0.51 GB |
| 131,072 | 1.879 GB | 0.044 GB | 1.92 GB |

Assumptions: the cache is f16, and the runtime allocates it by this formula. A quantised cache, or a runtime that allocates more, changes these numbers. Not measured.

### 3.6 Overhead (assumption, unsourced)

Runtime buffers are assumed to be 10% of weights plus KV cache. No source supports this figure. It is an assumption, not a measurement.

## 4. Two-model total on a 32 GB host

The table uses decimal GB: 32 GB = 32 × 10^9 bytes. This is the stricter reading. Context is 32,768 tokens.

| Work model file | Work weights | KV cache (32k) | Overhead (10%, assumed) | Total with work model | Left for the triage model |
|---|---|---|---|---|---|
| BF16 | 24.31 GB | 0.51 GB | 2.48 GB | 27.31 GB | 4.69 GB |
| Q8_0 | 12.93 GB | 0.51 GB | 1.34 GB | 14.78 GB | 17.22 GB |
| Q6_K | 10.88 GB | 0.51 GB | 1.14 GB | 12.53 GB | 19.47 GB |
| Q4_K_M | 8.07 GB | 0.51 GB | 0.86 GB | 9.44 GB | 22.56 GB |
| MXFP4_MOE | 7.03 GB | 0.51 GB | 0.75 GB | 8.30 GB | 23.70 GB |

How to read the last column: it is arithmetic room for the triage model's weights. It does not name or size a model. For example, with the BF16 work model, 4.69 GB leaves room for about 4.4 B weights at Q8_0 or about 8.3 B weights at Q4_K (section 3.4).

At 131,072 tokens the KV cache is 1.92 GB, which is 1.41 GB more than at 32,768 tokens. With the 10% overhead, each "Left" value falls by about 1.55 GB.

If 32 GB means 32 GiB (34.36 × 10^9 bytes), each "Left" value is larger by about 2.4 GB.

## 5. What this does not show

- Spec 10.9 bullet 1 is **not measured**. No run on a 32 GB host has been done. No model adapter exists.
- Runtime memory (compute buffers, allocator behaviour, fragmentation) is not measured.
- The operating system, the coding agent and the engine are not counted.
- The triage model is not named, so its size is not known. The "Left" column is a limit, not a result.

## 6. Sources

Retrieved 2026-12-08.

- [S1] JetBrains, "Mellum2.1 gets to work", 2026-10. https://blog.jetbrains.com/ai/2026/10/mellum2-1-gets-to-work-a-fast-open-model-for-coding-agents/ . States: 12B mixture-of-experts model, 2.5B active parameters, Apache 2.0; GGUF builds "coming soon".
- [S2] Hugging Face, "Introducing Mellum2: A 12B Mixture-of-Experts Model by JetBrains". https://huggingface.co/blog/jetbrains/mellum2-launch . States: 12B total, 2.5B active per token, Apache 2.0.
- [S3] Config of `JetBrains/Mellum2.1-12B-A2.5B-Instruct`. https://huggingface.co/JetBrains/Mellum2.1-12B-A2.5B-Instruct/raw/main/config.json . Architecture values in section 3.1.
- [S4] File tree of `JetBrains/Mellum2.1-12B-A2.5B-Instruct`. https://huggingface.co/api/models/JetBrains/Mellum2.1-12B-A2.5B-Instruct/tree/main?recursive=true . Five safetensors shards, total 24,300,538,808 bytes.
- [S5] File tree of `JetBrains/Mellum2.1-12B-A2.5B-Instruct-GGUF`. https://huggingface.co/api/models/JetBrains/Mellum2.1-12B-A2.5B-Instruct-GGUF/tree/main?recursive=true . GGUF file sizes in section 3.3.
- [S6] llama.cpp, `ggml/src/ggml-common.h`, master branch. https://raw.githubusercontent.com/ggml-org/llama.cpp/master/ggml/src/ggml-common.h . `ggml_half` (line 6), `QK_K` (line 89), `K_SCALE_SIZE` (line 90), `block_q8_0` (line 256), `block_q4_K` (line 338), `block_q5_K` (line 356), `block_q6_K` (line 368).

Line numbers refer to the files as retrieved on 2026-12-08. They may move.
