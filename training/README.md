# Training an own model

Fine-tuning teaches a model your **way of answering**: tone, format, your company's words, questions that come
up again and again. It is not a reliable way to store facts that change (prices, policies): keep those in a
knowledge base, which the bot searches every time. The two work together.

| Step | Where | What |
|---|---|---|
| 1. Data | App: **Admin → Training data** | Download the JSONL (tick **Keep 10% aside** for a test file) |
| 2. Train | Google Colab: [`finetune_unsloth.ipynb`](finetune_unsloth.ipynb) | LoRA fine-tune of Qwen 2.5 7B (or Llama 3.1 8B) on a free T4 GPU |
| 3. Save | Same notebook | GGUF file, copied to Google Drive |
| 4. Run | Your server: Ollama + [`Modelfile`](Modelfile) | `ollama create company-assistant -f Modelfile` |
| 5. Use | `backend/.env` | As the backup model (below) |
| 6. Check | Notebook step 7, then the app | Compare with the current bot before relying on it |

## 1. Data

Admin → Training data shows how many examples there are. Aim for **500 or more**; fewer changes the model
little. The best examples are verified answers, so keep verifying 👍 answers and adding knowledge-base FAQs.

## 2–3. Train in Colab

1. Open [colab.research.google.com](https://colab.research.google.com) → **Upload** → `finetune_unsloth.ipynb`.
2. **Runtime → Change runtime type → T4 GPU**.
3. **Runtime → Run all**. It asks for the JSONL files, shows the base model's answers, trains, tests on the
   test file and copies the `.gguf` file to Google Drive (`MyDrive/ai-training`).

Settings are in the notebook's first cell (base model, LoRA rank, learning rate). If Unsloth has changed since
this notebook was written and a cell fails, compare it with Unsloth's own current Qwen notebook.

## 4. Run it with Ollama

On the server (Windows, Linux or Mac), install [Ollama](https://ollama.com), then in this folder:

```
# put the .gguf from Google Drive here and set its name in the FROM line of Modelfile
ollama create company-assistant -f Modelfile
ollama run company-assistant "Legal course ka price kya hai?"
```

A 7B model at q4_k_m needs about 6 GB of memory. With a GPU (8 GB+) answers come in seconds; on CPU only it is
much slower: train `Qwen2.5-3B` instead.

## 5. Use it in the bot

In `backend/.env`, as the backup model (used when Groq is down or out of requests):

```
FALLBACK_API_URL=http://localhost:11434/v1
FALLBACK_MODEL=company-assistant
FALLBACK_VISION=false
```

This replaces the current backup model (for example Gemini): there is one backup at a time. Restart the
backend. **Admin → Overview → AI** shows the backup model.

## 6. Check before relying on it

Ask the questions from the test file in the app and compare with the current bot (Groq). Look at numbers and
names especially: a small trained model can mix them up. Train again when you have clearly more examples
(the notebook can also save the LoRA adapter to continue from).
