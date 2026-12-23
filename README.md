# SetMeFit Face — AI Facial Recognition Gym Attendance

Hands-free, on-device facial recognition gym attendance scanner built with **React + Vite + TypeScript + Capacitor Android + Supabase**, designed for standalone testing and seamless drop-in integration with your existing **ApexGym** database (`gyms`, `members`, `staff`, `attendance_logs`).

---

## Architecture & Security Highlights

1. **100% Genuine On-Device ML Pipeline (Zero Cloud Inference, Works Offline)**
   - **Detection, 3D Mesh & Blendshapes**: Google MediaPipe Tasks Vision (`public/models/face_landmarker.task`) running locally via WebAssembly/WebGL (478 3D landmarks + 52 facial blendshapes).
   - **5-Point Umeyama Similarity Alignment**: Closed-form 2D least-squares similarity transform (`src/lib/faceAlignment.ts`) aligns the eyes, nose, and mouth corners onto the canonical `112×112` ArcFace coordinate frame regardless of Android OEM front-camera mirroring or head tilt.
   - **512-D Deep Face Recognition**: InsightFace MobileFaceNet ArcFace (`public/models/w600k_mbf.onnx`) running locally via **ONNX Runtime Web SIMD** (`src/lib/faceEngine.ts`), extracting L2-normalized 512-dimensional embeddings and matching against 3-pose member centroids + pose galleries.
2. **Multi-Signal Liveness Anti-Spoofing (`src/lib/liveness.ts`)**
   - Combines **3D Nose-to-Cheek Depth Protrusion Ratio**, **52-Blendshape Ocular Blink / Facial Muscle Micro-Dynamics**, **3D Head Parallax Tracking**, and **Laplacian Sharpness / Screen-Glare Filtering** to block printed photos and static phone screen spoofing.
   - Supports **Standard Walk-Up Mode** (~0.6–1.0s hands-free check-in) and **Strict Blink / 3D Head-Turn Mode**.
3. **Zero-Knowledge Client-Side Biometric Encryption (`src/lib/crypto.ts`)**
   - Facial embeddings are encrypted **on-device** using **AES-256-GCM** with keys derived via **PBKDF2-HMAC-SHA256 (210,000 iterations)**.
   - Ciphertext uses **Additional Authenticated Data (AAD)** bound to `gym:<gym_id>:member:<member_id>`, preventing cross-member or cross-gym ciphertext swapping.
   - Neither raw biometric vectors nor encryption keys ever leave the device; `service_role` and `sb_secret_` keys are strictly blocked.
4. **Consent, Fallback Check-In & Resilient Offline Sync (`src/lib/offlineStore.ts`)**
   - Database triggers (`trg_enforce_consent_on_template`, `trg_purge_template_on_revocation`) prevent storing a facial template without explicit recorded consent and automatically purge templates upon consent revocation.
   - Members who opt out of facial scanning can check in on the Kiosk via **Member `#ID` + PIN (or last 4 digits of registered phone)**.
   - Encrypted templates and member metadata are cached in IndexedDB; offline check-ins prevent duplicates locally and replay idempotently (`client_event_id`) through `record_verified_attendance` as soon as Wi-Fi/4G reconnects.

---

## Step-by-Step Milestone 1 Testing Guide

### Step 1: Set Up Your Test Supabase Database

1. Create a new Supabase project in the Supabase Dashboard.
2. Open **SQL Editor** -> **New Query**, paste the full contents of [`supabase/01_standalone_test_schema.sql`](./supabase/01_standalone_test_schema.sql), and click **Run**.
3. *(Optional for fast testing)* In **Authentication -> Providers -> Email**, toggle off **Confirm email** so test admin sign-ups log in immediately.
4. Copy your project's **Project URL** (`https://xxxx.supabase.co`) and **Publishable Key** (`sb_publishable_...`) or **Anon Key** from **Project Settings -> API**.

### Step 2: Run on Desktop Browser or Build for Android Phone

#### Option A — Quick Local Web / Mobile LAN Test
1. *(Optional)* Copy `.env.example` to `.env` and fill `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` — or simply paste them directly in the app's **Connect Test Supabase Project** screen!
2. Start the dev server:
   ```bash
   npm run dev
   ```
3. Open `http://localhost:5173` on your laptop (note: mobile browsers require HTTPS or Capacitor APK for `getUserMedia` camera access; use Option B below for your Android phone!).

#### Option B — Deploy Native Android Kiosk App (Capacitor)
1. Sync the production web bundle & ML models into the Android project:
   ```bash
   npm run cap:sync
   ```
2. Open the Android project in Android Studio (or build an APK directly with Gradle):
   ```bash
   npx cap open android
   ```
   Or build and install via USB debugging (`adb`):
   ```bash
   cd android && ./gradlew assembleDebug
   adb install -r app/build/outputs/apk/debug/app-debug.apk
   ```
3. Launch **SetMeFit Face** on your Android phone and grant **Camera** permission when prompted.

### Step 3: Enroll 10 Members & Verify Attendance

1. **Create Admin Account & Test Gym**:
   - In the app, connect your test Supabase URL & Publishable/Anon key, switch to **Create Account**, and sign up.
   - Click **Create Test Gym & 12 Members** to seed **SetMeFit Demo Gym** with 10 Active/Trial members + 1 Expired (`Rahul Deshmukh`) + 1 Frozen (`Neha Kapoor`).
2. **Initialize Biometric Encryption Vault**:
   - In the amber **Create Gym Biometric Encryption Passphrase** bar, set a 6+ character passphrase (check *"Remember encryption key on this trusted Android / Admin device"*) and click **Initialize Vault**.
3. **Enroll 10 Faces**:
   - Click **Enroll Face** next to 10 members (or add real people via **+ Add Member**).
   - Check the **Member Biometric Consent** box (and optionally enter a 4-digit fallback PIN), click **Continue to Face Scan**, and capture the 3 guided angles (`Look Straight`, `Slight Turn Left`, `Slight Turn Right`), then click **Encrypt (AES-256) & Save Template**.
4. **Test Continuous Hands-Free Recognition**:
   - Tap **Launch Kiosk Scanner** in the top bar.
   - Have each enrolled person walk up to the front camera without touching the phone:
     - Verify instant recognition (< 1s), member photo/avatar, full name, `ACTIVE`/`TRIAL` status pill, and check-in timestamp.
     - Verify a row appears in Supabase `public.attendance_logs` (`person_type = 'member'`, `verification_method = 'face_ai'`) and `public.members.last_visit` updates.
5. **Test Duplicate Check-In Prevention**:
   - Walk up again with an already checked-in member (wait > 8s after the first card dismisses): verify the blue **Already Checked In Today** notice appears and **no duplicate row** is inserted in `attendance_logs`.
6. **Test Expired, Frozen & Unrecognized Members**:
   - Change one enrolled member's status dropdown in Admin to **Expired** (or enroll `Rahul Deshmukh`), launch Kiosk, and verify the red **Membership Expired** alert blocks check-in.
   - Have an unenrolled person look at the Kiosk: verify the **Face Not Recognized** prompt appears.
7. **Test Photo Anti-Spoofing Liveness**:
   - Hold a still photo of an enrolled member in front of the front camera (especially in **Strict Blink / 3D Turn** mode under *Kiosk & Liveness Settings*): verify the HUD requests a live blink/3D motion and refuses to check in the static photo.
8. **Test Offline Mode & Automatic Sync**:
   - Turn on **Airplane Mode** on the Android phone while in Kiosk Scanner.
   - Have a fresh enrolled active member walk up: verify check-in succeeds immediately with the **`Saved Offline — Auto-Sync`** badge (and duplicate scan while still offline is also blocked!).
   - Turn Airplane Mode **off**: verify the top pill transitions back to **Online** and the queued check-in automatically syncs into Supabase `attendance_logs`.
9. **Test Dedicated Android Kiosk Auto-Startup**:
   - In **Kiosk & Liveness Settings**, enable **Android Dedicated Kiosk Startup** and set a **Kiosk Exit Admin PIN** (e.g. `2580`).
   - Force-close and reopen the Android app: verify it boots straight into the full-screen front-camera scanner and requires PIN `2580` to exit to Admin.

---

## Integrating Into Your Existing Live `ApexGym` Project Later

When you finish testing and are ready to connect to your live `ApexGym` project:
1. Run [`supabase/02_apexgym_live_integration.sql`](./supabase/02_apexgym_live_integration.sql) in the `ApexGym` SQL Editor (non-destructive: adds `member_biometric_consents`, `member_face_templates`, `face_kiosk_settings`, and the `record_verified_attendance` RPC while reusing your existing `gyms`, `members`, `staff`, and `attendance_logs` tables).
2. Point `.env` (or the app's Connection Setup) to your `ApexGym` URL and Publishable Key.
3. Also review enabling RLS on `public.gyms` (`ALTER TABLE "public"."gyms" ENABLE ROW LEVEL SECURITY;`) after confirming your existing web portal's public slug queries have an appropriate `SELECT` policy.
