# Use the official Node.js 18 image as the base image
FROM node:22

# Set the working directory in the container
WORKDIR /app

# Install pnpm globally
RUN ["npm", "install", "-g", "pnpm@9"]

# Copy the package.json and pnpm-lock.yaml files to the working directory
COPY apps/ynab-negative-rollover/package.json apps/ynab-negative-rollover/*-lock.* ./

# Install the dependencies using pnpm
RUN ["pnpm", "install", "--frozen-lockfile"]

# Copy the rest of the application code to the working directory
COPY apps/ynab-negative-rollover .

# Build the application
RUN ["pnpm", "build"]

# Start the application
CMD ["node", ".", "schedule"]
