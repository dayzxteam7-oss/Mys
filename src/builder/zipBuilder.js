const path = require('path');
const fs = require('fs-extra');
const { spawn } = require('child_process');
const { v4: uuidv4 } = require('uuid');
const AdmZip = require('adm-zip');

/**
 * Build APK from ZIP project (Flutter or Android Studio)
 */
async function buildFromZip(zipPath, projectType, buildType, onProgress) {
    const jobId = uuidv4();
    const tempDir = path.join(__dirname, '..', '..', 'temp', jobId);

    try {
        // Extract ZIP
        onProgress('📂 Extracting project files...');
        await fs.ensureDir(tempDir);

        const zip = new AdmZip(zipPath);
        zip.extractAllTo(tempDir, true);

        // Find project root (look for build.gradle or pubspec.yaml)
        const projectRoot = await findProjectRoot(tempDir, projectType);
        if (!projectRoot) {
            throw new Error(`Invalid ${projectType} project. Required files not found.`);
        }

        onProgress('🔍 Project detected: ' + projectType);

        // Build based on project type
        let apkPath;
        if (projectType === 'flutter') {
            apkPath = await buildFlutter(projectRoot, buildType, onProgress);
        } else {
            apkPath = await buildAndroid(projectRoot, buildType, onProgress);
        }

        // Clean up ZIP file
        await fs.remove(zipPath).catch(() => { });

        return {
            success: true,
            apkPath: apkPath,
            buildDir: tempDir
        };

    } catch (error) {
        // Cleanup on error
        await fs.remove(tempDir).catch(() => { });
        await fs.remove(zipPath).catch(() => { });

        return {
            success: false,
            error: error.message
        };
    }
}

/**
 * Find project root directory
 */
async function findProjectRoot(dir, projectType) {
    const targetFile = projectType === 'flutter' ? 'pubspec.yaml' : 'build.gradle';

    // Check current directory
    if (await fs.pathExists(path.join(dir, targetFile))) {
        return dir;
    }

    // Check subdirectories (in case ZIP has a root folder)
    const items = await fs.readdir(dir);
    for (const item of items) {
        const itemPath = path.join(dir, item);
        const stat = await fs.stat(itemPath);
        if (stat.isDirectory()) {
            if (await fs.pathExists(path.join(itemPath, targetFile))) {
                return itemPath;
            }
        }
    }

    return null;
}

/**
 * Validate and fix corrupt asset files
 * Detects corrupt images that cause "Failed to bundle asset files" error
 */
async function validateAssets(projectDir, onProgress) {
    onProgress('🔍 Validating asset files...');

    const assetsDir = path.join(projectDir, 'assets');
    const imagesDir = path.join(projectDir, 'images');
    const corruptFiles = [];
    const imageExtensions = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'];

    // Directories to check for images
    const dirsToCheck = [assetsDir, imagesDir];

    // Also check common asset subdirectories
    if (await fs.pathExists(assetsDir)) {
        try {
            const assetSubdirs = await fs.readdir(assetsDir);
            for (const subdir of assetSubdirs) {
                const subdirPath = path.join(assetsDir, subdir);
                const stat = await fs.stat(subdirPath).catch(() => null);
                if (stat?.isDirectory()) {
                    dirsToCheck.push(subdirPath);
                }
            }
        } catch (e) { /* ignore */ }
    }

    // Check each directory for images
    for (const dir of dirsToCheck) {
        if (!await fs.pathExists(dir)) continue;

        try {
            const files = await fs.readdir(dir);
            for (const file of files) {
                const filePath = path.join(dir, file);
                const ext = path.extname(file).toLowerCase();

                if (!imageExtensions.includes(ext)) continue;

                try {
                    const stat = await fs.stat(filePath);

                    // Check if file is too small (likely corrupt)
                    if (stat.size < 10) {
                        console.log(`[VALIDATE] Corrupt file (too small): ${filePath}`);
                        corruptFiles.push(filePath);
                        continue;
                    }

                    // Check file header for valid image signature
                    // Read only first 12 bytes for header check
                    const fileBuffer = await fs.readFile(filePath);
                    const buffer = fileBuffer.slice(0, 12);

                    const isValidImage =
                        // PNG signature: 89 50 4E 47
                        (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) ||
                        // JPEG signature: FF D8 FF
                        (buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) ||
                        // GIF signature: GIF87a or GIF89a
                        (buffer.toString('ascii', 0, 3) === 'GIF') ||
                        // WebP signature: RIFF....WEBP
                        (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') ||
                        // BMP signature: BM
                        (buffer[0] === 0x42 && buffer[1] === 0x4D);

                    if (!isValidImage) {
                        console.log(`[VALIDATE] Invalid image header: ${filePath}`);
                        corruptFiles.push(filePath);
                    }
                } catch (e) {
                    console.log(`[VALIDATE] Cannot read file: ${filePath} - ${e.message}`);
                    corruptFiles.push(filePath);
                }
            }
        } catch (e) {
            console.log(`[VALIDATE] Cannot scan directory: ${dir} - ${e.message}`);
        }
    }

    // Also check android res folders for corrupt images
    const androidResDir = path.join(projectDir, 'android', 'app', 'src', 'main', 'res');
    if (await fs.pathExists(androidResDir)) {
        try {
            const resDirs = await fs.readdir(androidResDir);
            for (const resDir of resDirs) {
                if (!resDir.startsWith('mipmap') && !resDir.startsWith('drawable')) continue;

                const resDirPath = path.join(androidResDir, resDir);
                const stat = await fs.stat(resDirPath).catch(() => null);
                if (!stat?.isDirectory()) continue;

                const resFiles = await fs.readdir(resDirPath);
                for (const file of resFiles) {
                    const filePath = path.join(resDirPath, file);
                    const ext = path.extname(file).toLowerCase();

                    if (!imageExtensions.includes(ext)) continue;

                    try {
                        const stat = await fs.stat(filePath);
                        if (stat.size < 10) {
                            console.log(`[VALIDATE] Corrupt Android res file: ${filePath}`);
                            corruptFiles.push(filePath);
                        }
                    } catch (e) {
                        corruptFiles.push(filePath);
                    }
                }
            }
        } catch (e) { /* ignore */ }
    }

    // Remove corrupt files
    if (corruptFiles.length > 0) {
        onProgress(`⚠️ Found ${corruptFiles.length} corrupt image(s), removing...`);
        for (const file of corruptFiles) {
            try {
                await fs.remove(file);
                console.log(`[VALIDATE] Removed corrupt file: ${file}`);
            } catch (e) {
                console.log(`[VALIDATE] Failed to remove: ${file} - ${e.message}`);
            }
        }
    } else {
        console.log('[VALIDATE] All asset files are valid');
    }

    return { corruptFiles: corruptFiles.length };
}

/**
 * Fix settings.gradle for Flutter 3.x compatibility
 * Prevents "Failed to apply plugin 'dev.flutter.flutter-plugin-loader'" error
 */
async function fixSettingsGradle(projectDir, onProgress) {
    const settingsPath = path.join(projectDir, 'android', 'settings.gradle');

    if (!await fs.pathExists(settingsPath)) {
        console.log('[FIX] settings.gradle not found, skipping');
        return;
    }

    try {
        let content = await fs.readFile(settingsPath, 'utf8');
        let modified = false;

        // Check if using old format (include ':app' style)
        const hasOldFormat = content.includes("include ':app'") &&
            !content.includes('pluginManagement');

        if (hasOldFormat) {
            onProgress('⚙️ Updating settings.gradle to Flutter 3.x format...');

            // New Flutter 3.x settings.gradle format
            const newContent = `pluginManagement {
    def flutterSdkPath = {
        def properties = new Properties()
        file("local.properties").withInputStream { properties.load(it) }
        def flutterSdkPath = properties.getProperty("flutter.sdk")
        assert flutterSdkPath != null, "flutter.sdk not set in local.properties"
        return flutterSdkPath
    }()

    includeBuild("\${flutterSdkPath}/packages/flutter_tools/gradle")

    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

plugins {
    id "dev.flutter.flutter-plugin-loader" version "1.0.0"
    id "com.android.application" version "7.3.0" apply false
    id "org.jetbrains.kotlin.android" version "1.7.10" apply false
}

include ":app"
`;
            await fs.writeFile(settingsPath, newContent);
            console.log('[FIX] Updated settings.gradle to new Flutter format');
            modified = true;
        }

        // Also check for missing pluginManagement block
        if (!content.includes('pluginManagement') && content.includes('dev.flutter.flutter-plugin-loader')) {
            onProgress('⚙️ Fixing settings.gradle plugin management...');

            // Add pluginManagement at the beginning
            const pluginMgmt = `pluginManagement {
    def flutterSdkPath = {
        def properties = new Properties()
        file("local.properties").withInputStream { properties.load(it) }
        def flutterSdkPath = properties.getProperty("flutter.sdk")
        assert flutterSdkPath != null, "flutter.sdk not set in local.properties"
        return flutterSdkPath
    }()

    includeBuild("\${flutterSdkPath}/packages/flutter_tools/gradle")

    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

`;
            content = pluginMgmt + content;
            await fs.writeFile(settingsPath, content);
            console.log('[FIX] Added pluginManagement block to settings.gradle');
            modified = true;
        }

        if (modified) {
            console.log('[FIX] settings.gradle has been updated');
        }

    } catch (e) {
        console.log('[FIX] Could not update settings.gradle:', e.message);
    }
}

/**
 * Build Flutter project
 */
async function buildFlutter(projectDir, buildType, onProgress) {
    const homeDir = process.env.HOME || process.env.USERPROFILE || '/root';

    // ============================================
    // STEP 0: Validate asset files (fix corrupt images)
    // This prevents "Failed to bundle asset files" error
    // ============================================
    await validateAssets(projectDir, onProgress);

    // ============================================
    // STEP 0.5: Fix settings.gradle for Flutter 3.x
    // This prevents "Failed to apply plugin 'dev.flutter.flutter-plugin-loader'" error
    // ============================================
    await fixSettingsGradle(projectDir, onProgress);

    // ============================================
    // STEP 1: Aggressive Gradle cache cleanup using shell command
    // This fixes JetifyTransform failures with Flutter engine JARs
    // ============================================
    onProgress('🗑️ Cleaning Gradle caches (aggressive)...');

    try {
        // Use shell command for guaranteed deletion on Linux
        // Clean ALL Flutter-related caches to prevent JAR corruption issues
        await runCommand('rm', ['-rf',
            `${homeDir}/.gradle/caches/transforms-3`,
            `${homeDir}/.gradle/caches/transforms-4`,
            `${homeDir}/.gradle/caches/modules-2/files-2.1/io.flutter`,
            `${homeDir}/.gradle/caches/modules-2/metadata-*`,
            `${homeDir}/.gradle/caches/jars-8`,
            `${homeDir}/.gradle/caches/jars-9`,
            `${homeDir}/.gradle/caches/journal-1`,
            `${homeDir}/.pub-cache/hosted/pub.dev/webview_flutter*`,
            `${projectDir}/.gradle`,
            `${projectDir}/android/.gradle`,
            `${projectDir}/build`,
            `${projectDir}/android/app/build`,
            `${projectDir}/android/build`
        ], projectDir).catch(() => { });
    } catch (e) {
        console.log('[CLEAN] Shell cleanup partial:', e.message);
    }

    // Also try fs-based cleanup as fallback
    const gradleCacheDirs = [
        path.join(homeDir, '.gradle', 'caches', 'transforms-3'),
        path.join(homeDir, '.gradle', 'caches', 'transforms-4'),
        path.join(homeDir, '.gradle', 'caches', 'modules-2', 'files-2.1', 'io.flutter'),
        path.join(homeDir, '.gradle', 'caches', 'jars-8'),
        path.join(homeDir, '.gradle', 'caches', 'jars-9'),
        path.join(homeDir, '.gradle', 'caches', 'journal-1'),
        path.join(projectDir, '.gradle'),
        path.join(projectDir, 'android', '.gradle'),
        path.join(projectDir, 'build'),
        path.join(projectDir, 'android', 'app', 'build'),
        path.join(projectDir, 'android', 'build')
    ];

    for (const cacheDir of gradleCacheDirs) {
        try {
            await fs.remove(cacheDir);
        } catch (e) { /* ignore */ }
    }

    // ============================================
    // STEP 2: Disable Jetifier in gradle.properties
    // This prevents JetifyTransform from running on Flutter JARs
    // ============================================
    onProgress('⚙️ Configuring Gradle properties...');
    const gradlePropsPath = path.join(projectDir, 'android', 'gradle.properties');
    try {
        let gradleProps = '';
        if (await fs.pathExists(gradlePropsPath)) {
            gradleProps = await fs.readFile(gradlePropsPath, 'utf8');
        }

        // Add/update critical properties
        // CPU Optimization: Reduced heap to 1.5GB, limited GC workers, disabled parallel
        const propsToSet = {
            // Memory: 1.5GB heap, 256MB metaspace (reduced from 2GB to prevent OOM)
            'org.gradle.jvmargs': '-Xmx1536m -XX:MaxMetaspaceSize=256m -XX:+UseSerialGC -XX:ParallelGCThreads=1 -Dfile.encoding=UTF-8',
            'android.useAndroidX': 'true',
            'android.enableJetifier': 'false',  // CRITICAL: Disable Jetifier for Flutter
            'org.gradle.daemon': 'false',
            'org.gradle.parallel': 'false',     // Disable parallel to reduce CPU load
            'org.gradle.caching': 'false',
            'org.gradle.workers.max': '1',      // Limit worker threads to 1
            'kotlin.compiler.execution.strategy': 'in-process'  // Reduce forked processes
        };

        for (const [key, value] of Object.entries(propsToSet)) {
            const regex = new RegExp(`^${key}=.*$`, 'm');
            if (regex.test(gradleProps)) {
                gradleProps = gradleProps.replace(regex, `${key}=${value}`);
            } else {
                gradleProps += `\n${key}=${value}`;
            }
        }

        await fs.writeFile(gradlePropsPath, gradleProps.trim() + '\n');
        console.log('[CONFIG] Updated gradle.properties with Jetifier disabled');
    } catch (e) {
        console.log('[CONFIG] Could not update gradle.properties:', e.message);
    }

    // ============================================
    // STEP 3: Flutter clean and pub get
    // ============================================
    onProgress('🧹 Running flutter clean...');
    await runCommand('flutter', ['clean'], projectDir).catch(() => { });

    onProgress('📦 Getting Flutter dependencies...');
    await runCommand('flutter', ['pub', 'get'], projectDir, onProgress);

    // ============================================
    // STEP 4: Build APK
    // ============================================
    onProgress('🔨 Building Flutter APK (this may take a while)...');
    const buildArgs = buildType === 'release'
        ? ['build', 'apk', '--release', '--no-tree-shake-icons']
        : ['build', 'apk', '--debug'];

    // Start keep-alive progress updates during build
    let keepAliveStep = 0;
    const buildingMessages = [
        '🔨 Compiling Dart code...',
        '⚙️ Processing resources...',
        '📦 Packaging APK...',
        '🔧 Optimizing assets...',
        '🚀 Building native code...',
        '📱 Generating APK bundle...'
    ];

    const keepAliveInterval = setInterval(() => {
        keepAliveStep++;
        const message = buildingMessages[keepAliveStep % buildingMessages.length];
        onProgress(message);
    }, 15000); // Update every 15 seconds

    // Retry mechanism for race condition with concurrent builds
    let buildAttempt = 0;
    const maxAttempts = 2;
    let lastError = null;

    while (buildAttempt < maxAttempts) {
        buildAttempt++;

        try {
            await runCommand('flutter', buildArgs, projectDir, (output) => {
                // Pass real output to progress callback
                if (output && output.trim()) {
                    onProgress(output);
                }
            });

            // Success - break out of retry loop
            lastError = null;
            break;

        } catch (buildError) {
            lastError = buildError;
            clearInterval(keepAliveInterval);

            // Check if error is JAR/cache related (race condition)
            const errorMsg = buildError.message || '';
            const isJarError = errorMsg.includes('flutter_embedding') ||
                errorMsg.includes('FileNotFoundException') ||
                errorMsg.includes('Could not read file') ||
                errorMsg.includes('No such file or directory') ||
                errorMsg.includes('.jar');

            if (isJarError && buildAttempt < maxAttempts) {
                console.log(`[BUILD] JAR error detected, retry ${buildAttempt}/${maxAttempts}...`);
                onProgress(`⚠️ Cache error, retrying (${buildAttempt}/${maxAttempts})...`);

                // Re-download dependencies
                onProgress('📦 Re-downloading Flutter dependencies...');
                await runCommand('flutter', ['pub', 'get', '--enforce-lockfile'], projectDir).catch(() => { });
                await runCommand('flutter', ['pub', 'cache', 'repair'], projectDir).catch(() => { });

                // Restart keep-alive interval
                keepAliveStep = 0;
                continue;
            }

            // Not a JAR error or max retries reached
            throw buildError;
        }
    }

    clearInterval(keepAliveInterval);

    if (lastError) {
        throw lastError;
    }

    onProgress('✅ Build complete! Locating APK...');

    // Find APK
    const apkDir = path.join(projectDir, 'build', 'app', 'outputs', 'flutter-apk');
    const apkName = buildType === 'release' ? 'app-release.apk' : 'app-debug.apk';
    const apkPath = path.join(apkDir, apkName);

    if (!await fs.pathExists(apkPath)) {
        throw new Error('APK file not found after build');
    }

    // Copy to output
    const outputDir = path.join(__dirname, '..', '..', 'output');
    await fs.ensureDir(outputDir);
    const finalPath = path.join(outputDir, `flutter_${Date.now()}.apk`);
    await fs.copy(apkPath, finalPath);

    return finalPath;
}

/**
 * Build Android (Gradle) project
 */
async function buildAndroid(projectDir, buildType, onProgress) {
    const isWindows = process.platform === 'win32';
    const gradleCmd = isWindows ? 'gradlew.bat' : './gradlew';
    const gradlePath = path.join(projectDir, gradleCmd);

    // Check if gradlew exists, if not use global gradle
    let useGlobalGradle = false;
    if (!await fs.pathExists(gradlePath)) {
        useGlobalGradle = true;
    } else if (!isWindows) {
        // Make gradlew executable on Unix
        await fs.chmod(gradlePath, '755');
    }

    onProgress('🔨 Running Gradle build...');
    const buildTask = buildType === 'release' ? 'assembleRelease' : 'assembleDebug';

    // Standard build flags for VPS/Desktop - optimized for low CPU usage
    const gradleFlags = [
        buildTask,
        '--no-daemon',
        '--no-watch-fs',
        '--no-build-cache',
        '--no-parallel',              // Disable parallel to reduce CPU load
        '-Dorg.gradle.workers.max=1', // Limit worker threads to 1
        '-Dorg.gradle.native=false',
        '--stacktrace'
    ];

    if (useGlobalGradle) {
        await runCommand('gradle', gradleFlags, projectDir);
    } else {
        await runCommand(gradlePath, gradleFlags, projectDir);
    }

    // Find APK
    onProgress('📦 Locating APK file...');
    const apkPath = await findApk(projectDir, buildType);

    if (!apkPath) {
        throw new Error('APK file not found after build');
    }

    // Copy to output
    const outputDir = path.join(__dirname, '..', '..', 'output');
    await fs.ensureDir(outputDir);
    const finalPath = path.join(outputDir, `android_${Date.now()}.apk`);
    await fs.copy(apkPath, finalPath);

    return finalPath;
}

/**
 * Find APK file in build outputs
 */
async function findApk(projectDir, buildType) {
    const possiblePaths = [
        path.join(projectDir, 'app', 'build', 'outputs', 'apk', buildType, `app-${buildType}.apk`),
        path.join(projectDir, 'build', 'outputs', 'apk', buildType, `app-${buildType}.apk`),
        path.join(projectDir, 'app', 'build', 'outputs', 'apk', buildType, 'app-debug.apk'),
        path.join(projectDir, 'build', 'outputs', 'apk', buildType, 'app-debug.apk'),
    ];

    for (const p of possiblePaths) {
        if (await fs.pathExists(p)) {
            return p;
        }
    }

    // Recursive search as fallback
    return await findFileRecursive(projectDir, '.apk');
}

/**
 * Recursive file search
 */
async function findFileRecursive(dir, ext, maxDepth = 5, depth = 0) {
    if (depth > maxDepth) return null;

    try {
        const items = await fs.readdir(dir);
        for (const item of items) {
            const itemPath = path.join(dir, item);
            const stat = await fs.stat(itemPath);

            if (stat.isFile() && item.endsWith(ext)) {
                return itemPath;
            }

            if (stat.isDirectory() && !item.startsWith('.') && item !== 'node_modules') {
                const found = await findFileRecursive(itemPath, ext, maxDepth, depth + 1);
                if (found) return found;
            }
        }
    } catch (e) { }

    return null;
}

/**
 * Run command with promise
 * @param {string} cmd - Command to run
 * @param {string[]} args - Command arguments
 * @param {string} cwd - Working directory
 * @param {function} onOutput - Optional callback for streaming output
 */
function runCommand(cmd, args, cwd, onOutput = null) {
    return new Promise((resolve, reject) => {
        // Create log file for debugging
        const logDir = path.join(__dirname, '..', '..', 'logs');
        fs.ensureDirSync(logDir);
        const logFile = path.join(logDir, `build_${Date.now()}.log`);

        // Use nice/ionice on Linux to lower process priority (reduce CPU overload)
        const isLinux = process.platform === 'linux';
        let finalCmd = cmd;
        let finalArgs = args;

        if (isLinux && (cmd === 'flutter' || cmd.includes('gradle'))) {
            // nice -n 10: lower CPU priority, ionice -c 2 -n 4: best-effort IO with lower priority
            finalCmd = 'nice';
            finalArgs = ['-n', '10', 'ionice', '-c', '2', '-n', '4', cmd, ...args];
        }

        const proc = spawn(finalCmd, finalArgs, {
            cwd,
            shell: true,
            env: {
                ...process.env,
                // REDUCED heap memory to prevent CPU overload (1.5GB instead of 2GB)
                GRADLE_OPTS: '-Dorg.gradle.native=false -Dfile.encoding=UTF-8 -Xmx1536m -XX:MaxMetaspaceSize=256m -XX:+UseSerialGC -XX:ParallelGCThreads=1',
                _JAVA_OPTIONS: '-Xmx1536m -Dfile.encoding=UTF-8 -XX:+UseSerialGC',
                // Ensure NDK path is set
                ANDROID_NDK_HOME: process.env.ANDROID_NDK_HOME || '/opt/android-sdk/ndk/27.0.12077973'
            }
        });

        let stdout = '';
        let stderr = '';
        let lastActivity = Date.now();

        proc.stdout.on('data', (data) => {
            const text = data.toString();
            stdout += text;
            fs.appendFileSync(logFile, text); // Log to file
            lastActivity = Date.now();
            if (onOutput) {
                const lines = text.split('\n').filter(l => l.trim());
                if (lines.length > 0) {
                    onOutput(lines[lines.length - 1].substring(0, 150));
                }
            }
        });

        proc.stderr.on('data', (data) => {
            const text = data.toString();
            stderr += text;
            fs.appendFileSync(logFile, '[STDERR] ' + text); // Log stderr too
            lastActivity = Date.now();
            // Also forward important stderr to progress
            if (onOutput && (text.includes('error') || text.includes('Error') || text.includes('Exception'))) {
                onOutput('[!] ' + text.substring(0, 150));
            }
        });

        proc.on('close', (code) => {
            if (code === 0) {
                resolve(stdout);
            } else {
                // Extract meaningful error message from both stdout and stderr
                const allOutput = stdout + '\n' + stderr;

                // Save full output for debugging
                fs.writeFileSync(logFile + '.error', allOutput);
                console.log(`[DEBUG] Full error log saved to: ${logFile}.error`);

                // Better error extraction - look for more patterns
                const errorPatterns = [
                    /FAILURE:.*$/gm,
                    /error:.*$/gmi,
                    /Error:.*$/gm,
                    /Exception:.*$/gm,
                    /\* What went wrong:[\s\S]*?(?=\* Try:|\* Get more help|$)/gm,
                    /Could not.*$/gmi,
                    /Cannot.*$/gmi,
                    /failed.*$/gmi,
                    /not found.*$/gmi
                ];

                let errorLines = [];
                for (const pattern of errorPatterns) {
                    const matches = allOutput.match(pattern);
                    if (matches) {
                        errorLines.push(...matches);
                    }
                }

                // Remove duplicates and limit
                errorLines = [...new Set(errorLines)].slice(0, 10);

                let errorMsg;
                if (errorLines.length > 0) {
                    errorMsg = errorLines.join('\n');
                } else {
                    // Get last 20 lines as fallback
                    const lastLines = allOutput.split('\n').filter(l => l.trim()).slice(-20);
                    errorMsg = lastLines.join('\n') || `Build failed with code ${code}`;
                }

                // Include log file path in error
                errorMsg = errorMsg.substring(0, 1500) + `\n\n[Debug log: ${logFile}.error]`;
                reject(new Error(errorMsg));
            }
        });

        proc.on('error', (err) => {
            reject(err);
        });

        // Timeout after 30 minutes (increased from 10)
        const TIMEOUT_MS = 30 * 60 * 1000;
        const timeoutCheck = setInterval(() => {
            if (Date.now() - lastActivity > TIMEOUT_MS) {
                clearInterval(timeoutCheck);
                proc.kill();
                reject(new Error('Build timeout (30 minutes of inactivity)'));
            }
        }, 60000); // Check every minute

        proc.on('close', () => clearInterval(timeoutCheck));
    });
}

/**
 * Analyze project (flutter analyze or gradlew lint)
 * @param {string} projectDir - Project directory path
 * @param {string} projectType - 'flutter' or 'android'
 * @returns {Promise<{success: boolean, output?: string, error?: string}>}
 */
async function analyzeProject(projectDir, projectType) {
    try {
        let output;

        if (projectType === 'flutter') {
            output = await runCommand('flutter', ['analyze', '--no-fatal-infos'], projectDir);
        } else {
            const isWindows = process.platform === 'win32';
            const gradleCmd = isWindows ? 'gradlew.bat' : './gradlew';
            const gradlePath = path.join(projectDir, gradleCmd);

            if (!isWindows && await fs.pathExists(gradlePath)) {
                await fs.chmod(gradlePath, '755');
            }

            const cmd = await fs.pathExists(gradlePath) ? gradlePath : 'gradle';
            output = await runCommand(cmd, ['lint', '--no-daemon'], projectDir);
        }

        return { success: true, output };
    } catch (error) {
        return { success: false, error: error.message };
    }
}

/**
 * Cleanup project (flutter clean or gradlew clean)
 * @param {string} projectDir - Project directory path  
 * @param {string} projectType - 'flutter' or 'android'
 * @returns {Promise<{success: boolean, output?: string, error?: string, sizeBefore?: number, sizeAfter?: number}>}
 */
async function cleanupProject(projectDir, projectType) {
    try {
        // Get size before
        const sizeBefore = await getDirectorySize(projectDir);

        let output;

        if (projectType === 'flutter') {
            output = await runCommand('flutter', ['clean'], projectDir);

            // Also remove .dart_tool and build folders
            await fs.remove(path.join(projectDir, '.dart_tool')).catch(() => { });
            await fs.remove(path.join(projectDir, 'build')).catch(() => { });
            await fs.remove(path.join(projectDir, '.flutter-plugins')).catch(() => { });
            await fs.remove(path.join(projectDir, '.flutter-plugins-dependencies')).catch(() => { });
        } else {
            const isWindows = process.platform === 'win32';
            const gradleCmd = isWindows ? 'gradlew.bat' : './gradlew';
            const gradlePath = path.join(projectDir, gradleCmd);

            if (!isWindows && await fs.pathExists(gradlePath)) {
                await fs.chmod(gradlePath, '755');
            }

            const cmd = await fs.pathExists(gradlePath) ? gradlePath : 'gradle';
            output = await runCommand(cmd, ['clean', '--no-daemon'], projectDir);

            // Also remove build folders
            await fs.remove(path.join(projectDir, 'build')).catch(() => { });
            await fs.remove(path.join(projectDir, 'app', 'build')).catch(() => { });
            await fs.remove(path.join(projectDir, '.gradle')).catch(() => { });
        }

        // Get size after
        const sizeAfter = await getDirectorySize(projectDir);

        return {
            success: true,
            output,
            sizeBefore,
            sizeAfter,
            savedBytes: sizeBefore - sizeAfter
        };
    } catch (error) {
        return { success: false, error: error.message };
    }
}

/**
 * Get directory size in bytes
 */
async function getDirectorySize(dir) {
    let size = 0;
    try {
        const files = await fs.readdir(dir, { withFileTypes: true });
        for (const file of files) {
            const filePath = path.join(dir, file.name);
            if (file.isDirectory()) {
                size += await getDirectorySize(filePath);
            } else {
                const stat = await fs.stat(filePath);
                size += stat.size;
            }
        }
    } catch (e) { /* ignore */ }
    return size;
}

module.exports = { buildFromZip, analyzeProject, cleanupProject };
